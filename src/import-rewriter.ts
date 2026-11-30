import * as path from "node:path";
import { TextDecoder } from "node:util";

import * as ts from "typescript";
import * as vscode from "vscode";

const INDEX_FILE_NAME = "index.ts";

const EXCLUDED_GLOB =
  "**/{node_modules,dist,out,build,coverage,.git,.angular}/**";

const TYPESCRIPT_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

const CONFIG_FILE_NAMES = [
  "tsconfig.app.json",
  "tsconfig.json",
  "jsconfig.json",
];

interface ImportReplacement {
  range: vscode.Range;
  newModuleSpecifier: string;
}

interface ProjectConfiguration {
  configFilePath: string;
  options: ts.CompilerOptions;
}

/**
 * Updates imports inside one TypeScript document.
 *
 * Returns the number of changed import paths.
 */
export async function updateImportsInDocument(
  document: vscode.TextDocument,
): Promise<number> {
  if (!isSupportedDocument(document)) {
    return 0;
  }

  const version = document.version;
  const replacements = await findImportReplacements(document);
  if (document.isClosed || document.version !== version) {
    return 0;
  }

  const destinations = new Set(replacements.map((entry) => entry.newModuleSpecifier));
  const existing = await findRepeatedBarrelSpecifiers(document);
  for (const specifier of existing) {
    destinations.add(specifier);
  }
  return applyImportReplacements(document, version, replacements, destinations);
}

async function applyImportReplacements(
  document: vscode.TextDocument,
  version: number,
  replacements: readonly ImportReplacement[],
  destinations: ReadonlySet<string>,
): Promise<number> {
  if (
    document.isClosed ||
    document.version !== version ||
    (replacements.length === 0 && destinations.size === 0)
  ) {
    return 0;
  }

  const wasDirty = document.isDirty;
  const workspaceEdit = new vscode.WorkspaceEdit();

  for (const replacement of replacements) {
    workspaceEdit.replace(
      document.uri,
      replacement.range,
      replacement.newModuleSpecifier,
    );
  }

  const originalText = document.getText();
  let expectedText = originalText;
  for (const { range, newModuleSpecifier } of [...replacements].reverse()) {
    const start = document.offsetAt(range.start);
    const end = document.offsetAt(range.end);
    expectedText = expectedText.slice(0, start) + newModuleSpecifier + expectedText.slice(end);
  }

  const combined = mergeNamedBarrelImports(expectedText, document.uri, destinations, document.eol);
  let edit = workspaceEdit;
  if (combined !== expectedText) {
    edit = new vscode.WorkspaceEdit();
    replaceChangedText(edit, document, originalText, combined);
    expectedText = combined;
  }

  if (expectedText === originalText) {
    return 0;
  }

  const applied = await vscode.workspace.applyEdit(edit);

  if (!applied) {
    throw new Error(`Could not update imports in ${document.uri.fsPath}`);
  }

  // Save only when the rewrite is the sole edit since the document snapshot.
  if (!wasDirty && !document.isClosed && document.isDirty &&
      document.version === version + 1 && document.getText() === expectedText &&
      !(await document.save())) {
    throw new Error(`Could not save rewritten imports in ${document.uri.fsPath}`);
  }

  return replacements.length || 1;
}

async function findRepeatedBarrelSpecifiers(document: vscode.TextDocument): Promise<string[]> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const statement of parseDocument(document).statements) {
    if (!ts.isImportDeclaration(statement) || !getNamedBindings(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const name = statement.moduleSpecifier.text;
    if (seen.has(name)) {
      repeated.add(name);
    }
    seen.add(name);
  }

  if (repeated.size === 0) {
    return [];
  }

  const config = findProjectConfiguration(document.uri.fsPath);
  const barrels: string[] = [];
  for (const specifier of repeated) {
    const resolved = await resolveImportedFile(document.uri, specifier, config);
    if (resolved && isIndexFile(resolved)) {
      barrels.push(specifier);
    }
  }
  return barrels;
}

function replaceChangedText(
  edit: vscode.WorkspaceEdit,
  document: vscode.TextDocument,
  before: string,
  after: string,
): void {
  let start = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) {
    start++;
  }
  let suffix = 0;
  while (suffix < Math.min(before.length, after.length) - start &&
      before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) {
    suffix++;
  }

  // Positions cannot fall between the two characters of a CRLF.
  start = document.offsetAt(document.positionAt(start));
  const end = before.length - suffix;
  if (document.offsetAt(document.positionAt(end)) !== end) {
    suffix--;
  }
  edit.replace(document.uri, new vscode.Range(
    document.positionAt(start), document.positionAt(before.length - suffix),
  ), after.slice(start, after.length - suffix));
}

function mergeNamedBarrelImports(
  text: string,
  uri: vscode.Uri,
  destinations: ReadonlySet<string>,
  eol: vscode.EndOfLine,
): string {
  const source = ts.createSourceFile(uri.fsPath, text, ts.ScriptTarget.Latest, true, getScriptKind(uri));
  const groups = new Map<string, ts.ImportDeclaration[]>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause ||
        !ts.isStringLiteral(statement.moduleSpecifier) || !getNamedBindings(statement) ||
        !destinations.has(statement.moduleSpecifier.text) || /\/\/|\/\*/.test(statement.getText(source))) {
      continue;
    }

    const key = JSON.stringify([statement.moduleSpecifier.text, statement.importClause.isTypeOnly]);
    const group = groups.get(key) ?? [];
    group.push(statement);
    groups.set(key, group);
  }

  const edits: { start: number; end: number; text: string }[] = [];
  const printer = ts.createPrinter({
    newLine: eol === vscode.EndOfLine.CRLF ? ts.NewLineKind.CarriageReturnLineFeed : ts.NewLineKind.LineFeed,
  });
  for (const group of groups.values()) {
    if (group.length < 2 || group.filter((statement) => statement.importClause?.name).length > 1) {
      continue;
    }

    const [first, ...rest] = group;
    const firstClause = first.importClause!;
    const defaultName = group.find((statement) => statement.importClause?.name)?.importClause?.name;
    const elements = new Map<string, ts.ImportSpecifier>();
    for (const statement of group) {
      for (const binding of getNamedBindings(statement)!.elements) {
        const key = JSON.stringify([(binding.propertyName ?? binding.name).text, binding.name.text, binding.isTypeOnly]);
        elements.set(key, binding);
      }
    }

    const combined = ts.factory.updateImportDeclaration(first, first.modifiers,
      ts.factory.updateImportClause(firstClause, firstClause.isTypeOnly, defaultName,
        ts.factory.createNamedImports([...elements.values()])),
      first.moduleSpecifier, undefined,
    );
    ts.setEmitFlags(combined, ts.EmitFlags.NoLeadingComments | ts.EmitFlags.NoTrailingComments);
    edits.push({
      start: first.getStart(source), end: first.end,
      text: printer.printNode(ts.EmitHint.Unspecified, combined, source),
    });
    for (const statement of rest) {
      const start = statement.getStart(source);
      const lineStart = text.lastIndexOf("\n", start - 1) + 1;
      const newline = text.indexOf("\n", statement.end);
      const end = newline === -1 ? text.length : newline;
      const standalone = /^[ \t]*$/.test(text.slice(lineStart, start)) &&
        /^[ \t\r]*$/.test(text.slice(statement.end, end));
      edits.push({
        start: standalone ? lineStart : start,
        end: standalone ? (newline === -1 ? end : end + 1) : statement.end,
        text: "",
      });
    }
  }

  let merged = text;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    merged = merged.slice(0, edit.start) + edit.text + merged.slice(edit.end);
  }
  return merged;
}

/**
 * Updates imports in every supported TypeScript file
 * below rootUri.
 */
export async function updateAllImports(
  rootUri: vscode.Uri,
  progress?: vscode.Progress<{
    message?: string;
    increment?: number;
  }>,
  cancellationToken?: vscode.CancellationToken,
): Promise<{
  changedFiles: number;
  changedImports: number;
}> {
  const files = await vscode.workspace.findFiles(
    new vscode.RelativePattern(rootUri, "**/*.{ts,tsx,mts,cts}"),
    EXCLUDED_GLOB,
  );

  let changedFiles = 0;
  let changedImports = 0;

  for (let index = 0; index < files.length; index++) {
    if (cancellationToken?.isCancellationRequested) {
      break;
    }

    const fileUri = files[index];

    if (isIgnoredTypeScriptFile(fileUri)) {
      continue;
    }

    progress?.report({
      message: vscode.workspace.asRelativePath(fileUri),
      increment: files.length > 0 ? 100 / files.length : undefined,
    });

    const document = await vscode.workspace.openTextDocument(fileUri);

    const changedInFile = await updateImportsInDocument(document);

    if (changedInFile === 0) {
      continue;
    }

    changedFiles++;
    changedImports += changedInFile;
  }

  return {
    changedFiles,
    changedImports,
  };
}

async function findImportReplacements(
  document: vscode.TextDocument,
): Promise<ImportReplacement[]> {
  const version = document.version;
  const sourceText = document.getText();

  const sourceFile = ts.createSourceFile(
    document.uri.fsPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(document.uri),
  );

  const projectConfiguration = findProjectConfiguration(document.uri.fsPath);

  const replacements: ImportReplacement[] = [];
  const barrelFiles = new Map<string, Thenable<vscode.Uri[]>>();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }

    /*
     * Ignore side-effect imports:
     *
     * import './register';
     */
    if (!statement.importClause) {
      continue;
    }

    if (!ts.isStringLiteralLike(statement.moduleSpecifier)) {
      continue;
    }

    const originalSpecifier = statement.moduleSpecifier.text;

    const targetFileUri = await resolveImportedFile(
      document.uri,
      originalSpecifier,
      projectConfiguration,
    );

    if (!targetFileUri) {
      continue;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(targetFileUri);

    /*
     * Do not rewrite imports that resolve outside the
     * current workspace, such as npm packages.
     */
    if (!workspaceFolder) {
      continue;
    }

    const names = getImportedNames(statement.importClause);
    if (names.length === 0 || isIndexFile(targetFileUri)) {
      continue;
    }

    const workspaceKey = workspaceFolder.uri.toString();
    let indexes = barrelFiles.get(workspaceKey);
    if (!indexes) {
      indexes = vscode.workspace.findFiles(
        new vscode.RelativePattern(workspaceFolder.uri, "**/index.ts"),
        EXCLUDED_GLOB,
      );
      barrelFiles.set(workspaceKey, indexes);
    }
    const candidates: { indexUri: vscode.Uri; specifier: string }[] = [];
    for (const indexUri of await indexes) {
      const folder = parentUri(indexUri);
      if (isInsideOrEqual(folder, document.uri)) {
        continue;
      }

      const specifier = createBarrelModuleSpecifier(
        document.uri,
        originalSpecifier,
        targetFileUri,
        folder,
      );
      if (!specifier || specifier === originalSpecifier) {
        continue;
      }

      const resolved = await resolveImportedFile(
        document.uri,
        specifier,
        projectConfiguration,
      );
      if (
        resolved &&
        sameUri(resolved, indexUri) &&
        (await barrelDirectlyForwards(indexUri, targetFileUri, names))
      ) {
        candidates.push({ indexUri, specifier });
      }
    }

    if (candidates.length !== 1) {
      continue;
    }

    const [{ indexUri, specifier: newSpecifier }] = candidates;
    if (
      !exportsSameSymbols(
        targetFileUri,
        indexUri,
        names,
        projectConfiguration?.options,
      )
    ) {
      continue;
    }

    if (document.isClosed || document.version !== version) {
      return [];
    }

    const literalStart = statement.moduleSpecifier.getStart(sourceFile);

    /*
     * Exclude the opening and closing quote.
     */
    const replacementStart = literalStart + 1;

    const replacementEnd = statement.moduleSpecifier.getEnd() - 1;

    replacements.push({
      range: new vscode.Range(
        document.positionAt(replacementStart),
        document.positionAt(replacementEnd),
      ),
      newModuleSpecifier: newSpecifier,
    });
  }

  return replacements;
}

interface FileMove {
  oldUri: vscode.Uri;
  newUri: vscode.Uri;
}

export interface MovedBarrelImport {
  consumer: vscode.Uri;
  oldSpecifier: string;
  oldBarrel: vscode.Uri;
  localName: string;
  exportedName: string;
  target: vscode.Uri;
}

export async function captureMovedBarrelImports(
  moves: readonly FileMove[],
  token: vscode.CancellationToken,
): Promise<MovedBarrelImport[]> {
  const imports: MovedBarrelImport[] = [];
  for (const move of moves) {
    if (move.oldUri.scheme !== "file" ||
        !vscode.workspace.getWorkspaceFolder(move.oldUri) ||
        !vscode.workspace.getWorkspaceFolder(move.newUri) ||
        sameUri(parentUri(move.oldUri), parentUri(move.newUri))) {
      continue;
    }

    const stat = await vscode.workspace.fs.stat(move.oldUri);
    const files = stat.type & vscode.FileType.Directory
      ? await vscode.workspace.findFiles(
        new vscode.RelativePattern(move.oldUri, "**/*.{ts,tsx,mts,cts}"),
        EXCLUDED_GLOB,
      )
      : [move.oldUri];
    for (const oldFile of files) {
      if (token.isCancellationRequested) {
        return [];
      }
      if (!/\.(?:tsx?|mts|cts)$/i.test(oldFile.path) || isIgnoredTypeScriptFile(oldFile)) {
        continue;
      }

      const target = move.newUri.with({
        path: move.newUri.path + oldFile.path.slice(move.oldUri.path.length),
      });
      imports.push(...await captureFileImports(oldFile, target, moves, token));
    }
  }
  return imports;
}

async function captureFileImports(
  oldFile: vscode.Uri,
  target: vscode.Uri,
  moves: readonly FileMove[],
  token: vscode.CancellationToken,
): Promise<MovedBarrelImport[]> {
  const document = await vscode.workspace.openTextDocument(oldFile);
  const source = parseDocument(document);
  const names = new Set<string>();
  const positions: ts.Node[] = [];
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause &&
        ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        names.add(element.name.text);
        positions.push(element.propertyName ?? element.name);
      }
      continue;
    }

    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )) {
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          names.add(declaration.name.text);
          positions.push(declaration.name);
        }
      }
    } else if ((ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)) && statement.name) {
      names.add(statement.name.text);
      positions.push(statement.name);
    }
  }

  const consumers = new Map<string, vscode.Uri>();
  for (const position of positions) {
    if (token.isCancellationRequested) {
      return [];
    }
    const references = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider",
      oldFile,
      document.positionAt(position.getStart(source)),
    );
    for (const reference of references ?? []) {
      const uri = reference.uri;
      if (uri.scheme === "file" && !isIndexFile(uri) &&
          vscode.workspace.getWorkspaceFolder(uri) &&
          !moves.some(({ oldUri }) => isInsideOrEqual(oldUri, uri))) {
        consumers.set(uri.toString(), uri);
      }
    }
  }

  const imports: MovedBarrelImport[] = [];
  for (const consumer of consumers.values()) {
    if (token.isCancellationRequested) {
      return [];
    }
    const consumerDocument = await vscode.workspace.openTextDocument(consumer);
    const config = findProjectConfiguration(consumer.fsPath);
    for (const statement of parseDocument(consumerDocument).statements) {
      const bindings = getNamedBindings(statement);
      if (!bindings || !ts.isImportDeclaration(statement) ||
          !ts.isStringLiteral(statement.moduleSpecifier)) {
        continue;
      }
      const oldSpecifier = statement.moduleSpecifier.text;
      const oldBarrel = await resolveImportedFile(consumer, oldSpecifier, config);
      if (!oldBarrel || !isIndexFile(oldBarrel)) {
        continue;
      }

      for (const binding of bindings.elements) {
        const exportedName = (binding.propertyName ?? binding.name).text;
        if (names.has(exportedName) && exportsSameSymbols(oldFile, oldBarrel, [exportedName], config?.options)) {
          imports.push({ consumer, oldSpecifier, oldBarrel, localName: binding.name.text, exportedName, target });
        }
      }
    }
  }
  return imports;
}

export async function repairMovedBarrelImports(imports: readonly MovedBarrelImport[]): Promise<number> {
  const byConsumer = new Map<string, MovedBarrelImport[]>();
  for (const entry of imports) {
    const key = entry.consumer.toString();
    const entries = byConsumer.get(key) ?? [];
    entries.push(entry);
    byConsumer.set(key, entries);
  }

  let updated = 0;
  for (const entries of byConsumer.values()) {
    const { consumer } = entries[0];
    if (!(await isFile(consumer))) {
      continue;
    }
    const document = await vscode.workspace.openTextDocument(consumer);
    const version = document.version;
    const source = parseDocument(document);
    const existingSpecifiers = source.statements.flatMap((statement) =>
      ts.isImportDeclaration(statement) && getNamedBindings(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) ? [statement.moduleSpecifier.text] : [],
    );
    const config = findProjectConfiguration(consumer.fsPath);
    const replacements: ImportReplacement[] = [];
    const destinations = new Set<string>();
    const printer = ts.createPrinter({
      newLine: document.eol === vscode.EndOfLine.CRLF ? ts.NewLineKind.CarriageReturnLineFeed : ts.NewLineKind.LineFeed,
    });

    for (const statement of source.statements) {
      const bindings = getNamedBindings(statement);
      if (!bindings || !ts.isImportDeclaration(statement) ||
          !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) {
        continue;
      }
      const specifier = statement.moduleSpecifier.text;
      const remaining: ts.ImportSpecifier[] = [];
      const groups = new Map<string, ts.ImportSpecifier[]>();
      for (const binding of bindings.elements) {
        const matches = entries.filter((entry) => entry.oldSpecifier === specifier &&
          entry.localName === binding.name.text &&
          entry.exportedName === (binding.propertyName ?? binding.name).text);
        const destination = matches.length === 1
          ? await findMovedImportDestination(matches[0], config, existingSpecifiers)
          : undefined;
        if (!destination) {
          remaining.push(binding);
          continue;
        }
        const group = groups.get(destination) ?? [];
        group.push(binding);
        groups.set(destination, group);
      }

      if (!groups.size || document.isClosed || document.version !== version) {
        continue;
      }

      const clause = statement.importClause;
      const printImport = (moduleName: string, elements: ts.ImportSpecifier[], keepDefault: boolean) => {
        const updated = ts.factory.updateImportDeclaration(
          statement, statement.modifiers,
          ts.factory.updateImportClause(
            clause, clause.isTypeOnly, keepDefault ? clause.name : undefined,
            elements.length ? ts.factory.updateNamedImports(bindings, elements) : undefined,
          ),
          moduleName === specifier ? statement.moduleSpecifier : ts.factory.createStringLiteral(
            moduleName, statement.moduleSpecifier.getText(source).startsWith("'"),
          ),
          undefined,
        );
        ts.setEmitFlags(updated, ts.EmitFlags.NoLeadingComments | ts.EmitFlags.NoTrailingComments);
        return printer.printNode(ts.EmitHint.Unspecified, updated, source);
      };
      const lines = remaining.length || clause.name ? [printImport(specifier, remaining, true)] : [];
      for (const [destination, elements] of groups) {
        lines.push(printImport(destination, elements, false));
        destinations.add(destination);
      }
      replacements.push({
        range: new vscode.Range(document.positionAt(statement.getStart(source)), document.positionAt(statement.end)),
        newModuleSpecifier: lines.join(document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n"),
      });
    }
    updated += await applyImportReplacements(document, version, replacements, destinations);
  }
  return updated;
}

async function findMovedImportDestination(
  entry: MovedBarrelImport,
  config: ProjectConfiguration | undefined,
  existingSpecifiers: readonly string[],
): Promise<string | undefined> {
  const { consumer, oldBarrel, oldSpecifier, exportedName, target } = entry;
  const root = vscode.workspace.getWorkspaceFolder(target)?.uri;
  if (!root || !(await isFile(target))) {
    return undefined;
  }

  const current = await resolveImportedFile(consumer, oldSpecifier, config);
  if (current && (!sameUri(current, oldBarrel) ||
      exportsSameSymbols(target, current, [exportedName], config?.options))) {
    return undefined;
  }

  for (let folder = parentUri(target); isInsideOrEqual(root, folder); folder = parentUri(folder)) {
    const index = vscode.Uri.joinPath(folder, INDEX_FILE_NAME);
    if (!isInsideOrEqual(folder, consumer) && !sameUri(index, oldBarrel) &&
        await isFile(index)) {
      const relative = createRelativeModuleSpecifier(consumer, folder);
      const resolved = await resolveImportedFile(consumer, relative, config);
      if (resolved && sameUri(resolved, index) &&
          await barrelDirectlyForwards(index, target, [exportedName]) &&
          exportsSameSymbols(target, index, [exportedName], config?.options)) {
        for (const specifier of existingSpecifiers) {
          const existing = await resolveImportedFile(consumer, specifier, config);
          if (existing && sameUri(existing, index)) {
            return specifier;
          }
        }
        return relative;
      }
    }
    if (sameUri(root, folder)) {
      break;
    }
  }
  if (!exportsSameSymbols(target, target, [exportedName], config?.options)) {
    return undefined;
  }
  return findDirectMoveSpecifier(consumer, target, config?.options, existingSpecifiers);
}

function findDirectMoveSpecifier(
  consumer: vscode.Uri,
  target: vscode.Uri,
  options: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  },
  existingSpecifiers: readonly string[],
): string | undefined {
  const mode = ts.getImpliedNodeFormatForFile(consumer.fsPath, undefined, ts.sys, options);
  const targetMode = ts.getImpliedNodeFormatForFile(target.fsPath, undefined, ts.sys, options);
  if (mode === ts.ModuleKind.CommonJS && targetMode === ts.ModuleKind.ESNext &&
      (options.module === ts.ModuleKind.Node16 || options.module === ts.ModuleKind.Node18)) {
    return undefined;
  }

  const relative = createRelativeModuleSpecifier(consumer, removeTypeScriptExtension(target));
  const extension = target.path.slice(target.path.lastIndexOf(".")).toLowerCase();
  const runtimeExtension = extension === ".mts" ? ".mjs" : extension === ".cts" ? ".cjs" :
    extension === ".tsx" && options.jsx === ts.JsxEmit.Preserve ? ".jsx" : ".js";
  const directSpecifiers = extension === ".mts" || extension === ".cts"
    ? [relative + runtimeExtension]
    : [relative, relative + runtimeExtension];

  for (const specifier of [...existingSpecifiers, ...directSpecifiers]) {
    const resolved = ts.resolveModuleName(
      specifier, consumer.fsPath, options, ts.sys, undefined, undefined, mode,
    ).resolvedModule;
    if (resolved && sameUri(vscode.Uri.file(resolved.resolvedFileName), target)) {
      return specifier;
    }
  }
  return undefined;
}

function parseDocument(document: vscode.TextDocument): ts.SourceFile {
  return ts.createSourceFile(document.uri.fsPath, document.getText(), ts.ScriptTarget.Latest,
    true, getScriptKind(document.uri));
}

function getNamedBindings(statement: ts.Statement): ts.NamedImports | undefined {
  const bindings = ts.isImportDeclaration(statement) && !statement.attributes
    ? statement.importClause?.namedBindings
    : undefined;
  return bindings && ts.isNamedImports(bindings) ? bindings : undefined;
}

function isIndexFile(uri: vscode.Uri): boolean {
  return /\/index\.(?:tsx?|mts|cts)$/i.test(uri.path);
}

function openContents(uri: vscode.Uri): string | undefined {
  return vscode.workspace.textDocuments
    .find((document) => sameUri(document.uri, uri))
    ?.getText();
}

async function barrelDirectlyForwards(
  indexUri: vscode.Uri,
  targetUri: vscode.Uri,
  names: readonly string[],
): Promise<boolean> {
  const remaining = new Set(names);
  const openText = openContents(indexUri);
  let text: string;
  try {
    text =
      openText ??
      new TextDecoder().decode(await vscode.workspace.fs.readFile(indexUri));
  } catch {
    return false;
  }

  const source = ts.createSourceFile(
    indexUri.fsPath,
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const config = findProjectConfiguration(indexUri.fsPath);
  for (const statement of source.statements) {
    if (
      !ts.isExportDeclaration(statement) ||
      statement.isTypeOnly ||
      !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }

    const resolved = await resolveImportedFile(
      indexUri,
      statement.moduleSpecifier.text,
      config,
    );
    if (!resolved || !sameUri(resolved, targetUri)) {
      continue;
    }

    if (!statement.exportClause) {
      for (const name of remaining) {
        if (name !== "default") {
          remaining.delete(name);
        }
      }
    } else if (ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (
          !element.isTypeOnly &&
          (!element.propertyName ||
            element.propertyName.text === element.name.text)
        ) {
          remaining.delete(element.name.text);
        }
      }
    }
  }

  return remaining.size === 0;
}

function exportsSameSymbols(
  targetUri: vscode.Uri,
  indexUri: vscode.Uri,
  names: readonly string[],
  options: ts.CompilerOptions = {},
): boolean {
  const compilerOptions = {
    ...options,
    noResolve: false,
    noLib: true,
    types: [],
  };
  const host = ts.createCompilerHost(compilerOptions);
  const readFile = host.readFile.bind(host);
  host.readFile = (fileName) =>
    openContents(vscode.Uri.file(fileName)) ?? readFile(fileName);

  const program = ts.createProgram(
    [targetUri.fsPath, indexUri.fsPath],
    compilerOptions,
    host,
  );
  const target = program.getSourceFile(targetUri.fsPath);
  const barrel = program.getSourceFile(indexUri.fsPath);
  if (
    !target ||
    !barrel ||
    program
      .getSemanticDiagnostics(barrel)
      .some((diagnostic) => diagnostic.code === 2308)
  ) {
    return false;
  }

  const checker = program.getTypeChecker();
  const exportsOf = (source: ts.SourceFile) => {
    const module = checker.getSymbolAtLocation(source);
    return new Map(
      module &&
        checker
          .getExportsOfModule(module)
          .map((symbol) => [symbol.getName(), symbol] as const),
    );
  };
  const targetExports = exportsOf(target);
  const barrelExports = exportsOf(barrel);
  const originalSymbol = (symbol: ts.Symbol) =>
    symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;

  return names.every((name) => {
    const original = targetExports.get(name);
    const forwarded = barrelExports.get(name);
    if (
      !original ||
      !forwarded ||
      forwarded.declarations?.some(ts.isTypeOnlyImportOrExportDeclaration)
    ) {
      return false;
    }
    const symbol = originalSymbol(original);
    return Boolean(
      symbol.declarations?.length && symbol === originalSymbol(forwarded),
    );
  });
}

/**
 * Resolves:
 *
 * ../components/button/button.component
 * src/app/components/button/button.component
 * @app/components/button/button.component
 */
async function resolveImportedFile(
  importerUri: vscode.Uri,
  moduleSpecifier: string,
  projectConfiguration?: ProjectConfiguration | undefined,
): Promise<vscode.Uri | undefined> {
  if (importerUri.scheme !== "file") {
    return undefined;
  }

  const configuration =
    projectConfiguration ?? findProjectConfiguration(importerUri.fsPath);

  /*
   * Let TypeScript perform the real module resolution.
   * This handles baseUrl, paths, extends and configured
   * module resolution behavior.
   */
  if (configuration) {
    const result = ts.resolveModuleName(
      moduleSpecifier,
      importerUri.fsPath,
      configuration.options,
      ts.sys,
    ).resolvedModule;
    if (!result || isNodeModulesPath(result.resolvedFileName)) {
      return undefined;
    }
    const resolvedUri = vscode.Uri.file(result.resolvedFileName);
    return (await isFile(resolvedUri)) ? resolvedUri : undefined;
  }

  /*
   * Relative-path fallback.
   */
  if (isRelativeModuleSpecifier(moduleSpecifier)) {
    return resolveFileFromBaseFolder(parentUri(importerUri), moduleSpecifier);
  }

  /*
   * Angular-style fallback:
   *
   * import { X } from 'src/app/...';
   *
   * Some projects use this even when TypeScript configuration
   * does not resolve it correctly for the extension.
   */
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(importerUri);

  if (workspaceFolder) {
    /*
     * Supports:
     *
     * src/app/services/goal.service
     * → <workspace>/src/app/services/goal.service
     */
    if (moduleSpecifier === "src" || moduleSpecifier.startsWith("src/")) {
      return resolveFileFromBaseFolder(workspaceFolder.uri, moduleSpecifier);
    }

    /*
     * Supports:
     *
     * app/services/goal.service
     * → <workspace>/src/app/services/goal.service
     */
    if (moduleSpecifier === "app" || moduleSpecifier.startsWith("app/")) {
      return resolveFileFromBaseFolder(
        vscode.Uri.joinPath(workspaceFolder.uri, "src"),
        moduleSpecifier,
      );
    }
  }
}

async function resolveFileFromBaseFolder(
  baseFolderUri: vscode.Uri,
  moduleSpecifier: string,
): Promise<vscode.Uri | undefined> {
  const normalizedSpecifier = moduleSpecifier.replace(/\\/g, "/");

  const unresolvedUri = vscode.Uri.joinPath(
    baseFolderUri,
    ...normalizedSpecifier.split("/"),
  );

  const directCandidates = [
    unresolvedUri,
    ...TYPESCRIPT_EXTENSIONS.map((extension) =>
      unresolvedUri.with({
        path: unresolvedUri.path + extension,
      }),
    ),
  ];

  for (const candidate of directCandidates) {
    if (await isFile(candidate)) {
      return candidate;
    }
  }

  for (const extension of TYPESCRIPT_EXTENSIONS) {
    const indexCandidate = vscode.Uri.joinPath(
      unresolvedUri,
      `index${extension}`,
    );

    if (await isFile(indexCandidate)) {
      return indexCandidate;
    }
  }

  return undefined;
}

/**
 * Creates the new barrel specifier while preserving
 * the style of the existing import.
 *
 * Examples:
 *
 * ../components/button/button.component
 * → ../components
 *
 * @app/components/button/button.component
 * → @app/components
 *
 * src/app/components/button/button.component
 * → src/app/components
 */
function createBarrelModuleSpecifier(
  importerUri: vscode.Uri,
  originalSpecifier: string,
  targetFileUri: vscode.Uri,
  barrelFolderUri: vscode.Uri,
): string | undefined {
  if (isRelativeModuleSpecifier(originalSpecifier)) {
    return createRelativeModuleSpecifier(importerUri, barrelFolderUri);
  }

  return createNonRelativeBarrelSpecifier(
    originalSpecifier,
    targetFileUri,
    barrelFolderUri,
  );
}

function createNonRelativeBarrelSpecifier(
  originalSpecifier: string,
  targetFileUri: vscode.Uri,
  barrelFolderUri: vscode.Uri,
): string | undefined {
  const normalizedOriginal = normalizeModuleSpecifier(originalSpecifier);

  const targetWithoutExtension = removeTypeScriptExtension(targetFileUri);

  let targetRelativeToBarrel = path.relative(
    barrelFolderUri.fsPath,
    targetWithoutExtension.fsPath,
  );

  targetRelativeToBarrel = targetRelativeToBarrel.replace(/\\/g, "/");

  if (!targetRelativeToBarrel || targetRelativeToBarrel.startsWith("..")) {
    return undefined;
  }

  const normalizedTargetSuffix = normalizeModuleSpecifier(
    targetRelativeToBarrel,
  );

  /*
   * Original:
   * @app/components/button/button.component
   *
   * Target suffix:
   * button/button.component
   *
   * Result:
   * @app/components
   */
  if (normalizedOriginal === normalizedTargetSuffix) {
    return ".";
  }

  const expectedSuffix = `/${normalizedTargetSuffix}`;

  if (!normalizedOriginal.endsWith(expectedSuffix)) {
    return undefined;
  }

  const result = normalizedOriginal.slice(0, -expectedSuffix.length);

  return result || ".";
}

export function findProjectConfiguration(
  sourceFilePath: string,
): ProjectConfiguration | undefined {
  let directory = path.dirname(sourceFilePath);
  const root = vscode.workspace.getWorkspaceFolder(
    vscode.Uri.file(sourceFilePath),
  )?.uri.fsPath;
  while (true) {
    for (const name of CONFIG_FILE_NAMES) {
      const configPath = path.join(directory, name);
      if (ts.sys.fileExists(configPath)) {
        const configuration = parseProjectConfiguration(configPath);
        if (configuration) {
          return configuration;
        }
      }
    }
    const parent = path.dirname(directory);
    if (
      parent === directory ||
      (root && normalizeFsPath(root) === normalizeFsPath(directory))
    ) {
      return undefined;
    }
    directory = parent;
  }
}

function parseProjectConfiguration(
  configFilePath: string,
): ProjectConfiguration | undefined {
  const readResult = ts.readConfigFile(configFilePath, ts.sys.readFile);

  if (readResult.error) {
    return undefined;
  }

  const parsedConfiguration = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    path.dirname(configFilePath),
    undefined,
    configFilePath,
  );

  return {
    configFilePath,
    options: parsedConfiguration.options,
  };
}

function createRelativeModuleSpecifier(
  importerUri: vscode.Uri,
  targetUri: vscode.Uri,
): string {
  const importerFolderPath = parentUri(importerUri).fsPath;

  let relativePath = path.relative(importerFolderPath, targetUri.fsPath);

  relativePath = relativePath.replace(/\\/g, "/");

  if (relativePath === "") {
    return ".";
  }

  if (!isRelativeModuleSpecifier(relativePath)) {
    relativePath = `./${relativePath}`;
  }

  return relativePath;
}

function isSupportedDocument(document: vscode.TextDocument): boolean {
  return (
    document.uri.scheme === "file" &&
    !isIgnoredTypeScriptFile(document.uri) &&
    ["typescript", "typescriptreact"].includes(document.languageId)
  );
}

function isIgnoredTypeScriptFile(uri: vscode.Uri): boolean {
  const lowerName = uri.path.toLowerCase();

  return (
    lowerName.endsWith("/index.ts") ||
    lowerName.endsWith("/index.tsx") ||
    lowerName.endsWith(".spec.ts") ||
    lowerName.endsWith(".test.ts") ||
    lowerName.endsWith(".d.ts")
  );
}

function getScriptKind(uri: vscode.Uri): ts.ScriptKind {
  const lowerPath = uri.path.toLowerCase();

  if (lowerPath.endsWith(".tsx")) {
    return ts.ScriptKind.TSX;
  }

  if (lowerPath.endsWith(".jsx")) {
    return ts.ScriptKind.JSX;
  }

  return ts.ScriptKind.TS;
}

function isRelativeModuleSpecifier(moduleSpecifier: string): boolean {
  return (
    moduleSpecifier === "." ||
    moduleSpecifier === ".." ||
    moduleSpecifier.startsWith("./") ||
    moduleSpecifier.startsWith("../")
  );
}

function normalizeModuleSpecifier(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "");
}

function normalizeFsPath(value: string): string {
  const normalized = path.normalize(value);

  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isNodeModulesPath(fileName: string): boolean {
  const normalized = fileName.replace(/\\/g, "/");

  return normalized.includes("/node_modules/");
}

async function isFile(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);

    return (stat.type & vscode.FileType.File) !== 0;
  } catch {
    return false;
  }
}

function parentUri(uri: vscode.Uri): vscode.Uri {
  const parentPath = path.posix.dirname(uri.path);

  return uri.with({
    path: parentPath,
  });
}

function isInsideOrEqual(parent: vscode.Uri, child: vscode.Uri): boolean {
  if (parent.scheme !== child.scheme || parent.authority !== child.authority) {
    return false;
  }

  const ignoreCase = process.platform === "win32" && parent.scheme === "file";
  const relativePath = path.posix.relative(
    ignoreCase ? parent.path.toLowerCase() : parent.path,
    ignoreCase ? child.path.toLowerCase() : child.path,
  );
  return relativePath !== ".." && !relativePath.startsWith("../") &&
    !path.posix.isAbsolute(relativePath);
}

function removeTypeScriptExtension(uri: vscode.Uri): vscode.Uri {
  return uri.with({
    path: uri.path.replace(/\.(?:tsx?|mts|cts)$/i, ""),
  });
}

function sameUri(left: vscode.Uri, right: vscode.Uri): boolean {
  if (process.platform === "win32") {
    return left.toString().toLowerCase() === right.toString().toLowerCase();
  }

  return left.toString() === right.toString();
}

function getImportedNames(importClause: ts.ImportClause): string[] {
  if (
    importClause.namedBindings &&
    ts.isNamespaceImport(importClause.namedBindings)
  ) {
    return [];
  }

  const names: string[] = [];

  if (importClause.name) {
    names.push("default");
  }

  if (
    importClause.namedBindings &&
    ts.isNamedImports(importClause.namedBindings)
  ) {
    for (const element of importClause.namedBindings.elements) {
      names.push(element.propertyName?.text ?? element.name.text);
    }
  }

  return [...new Set(names)];
}

/**
 * Preview shape for import updates.
 */
export interface ImportRewritePreview {
  fileUri: vscode.Uri;
  line: number;
  originalSpecifier: string;
  newSpecifier: string;
}

/**
 * Preview import rewrites in one TypeScript document.
 */
export async function previewImportRewritesInDocument(
  document: vscode.TextDocument,
): Promise<ImportRewritePreview[]> {
  if (!isSupportedDocument(document)) {
    return [];
  }

  const version = document.version;
  const replacements = await findImportReplacements(document);
  if (document.isClosed || document.version !== version) {
    return [];
  }

  return replacements.map((replacement) => ({
    fileUri: document.uri,
    line: replacement.range.start.line + 1,
    originalSpecifier: document.getText(replacement.range),
    newSpecifier: replacement.newModuleSpecifier,
  }));
}
