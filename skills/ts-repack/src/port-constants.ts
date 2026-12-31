// The numbers, strings and regular expression characters that the port itself writes
// (references/engine.md section 6), and the values of its expressions of numbers. The new inputs of
// `gate` are built around them as well.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { portFiles } from './checks/files.ts';
import { computedValues, type Lookup } from './lang/javascript/computed.ts';
import { isWritten } from './lang/javascript/syntax.ts';

/** A longer string of the port counts as its characters, so that a table in one string is bounded too. */
const LONG_STRING = 32;
/** Escapes of a regular expression that name a code point, and the other escapes, which name none. */
const REGEX_PART = /\\u\{([0-9a-f]+)\}|\\u([0-9a-f]{4})|\\x([0-9a-f]{2})|\\[pPk](?:\{[^}]*\}|<[^>]*>)|\\.|([\p{L}\p{N}]|[^\x00-\x7f])/giu;

/** The characters written in the source of a regular expression. ASCII punctuation is always tried. */
function regexCharacters(source: string): string[] {
  return Array.from(source.matchAll(REGEX_PART)).flatMap(([, braced, short, byte, literal]) => {
    if (literal !== undefined) {
      return [literal];
    }
    const hex = braced ?? short ?? byte;
    const code = hex === undefined ? NaN : parseInt(hex, 16);
    return code <= 0x10ffff ? [String.fromCodePoint(code)] : [];
  });
}

function isRegExpArgument(node: ts.Node): boolean {
  const call = node.parent;
  return (
    (ts.isNewExpression(call) || ts.isCallExpression(call)) &&
    ts.isIdentifier(call.expression) &&
    call.expression.text === 'RegExp' &&
    call.arguments?.[0] === node
  );
}

/** What the source files under `<unit>/src` write, in the order of the files and of the text. */
export function portConstants(dir: string): (string | number)[] {
  const found = new Set<string | number>();
  const addText = (text: string): void => {
    const parts = text.length > LONG_STRING ? Array.from(text) : [text];
    parts.filter((part) => part !== '').forEach((part) => found.add(part));
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      return;
    }
    if (ts.isNumericLiteral(node)) {
      found.add(Number(node.text));
    } else if (ts.isBigIntLiteral(node)) {
      found.add(BigInt(node.text.slice(0, -1)).toString());
    } else if (ts.isStringLiteralLike(node)) {
      if (isRegExpArgument(node)) {
        regexCharacters(node.text).forEach(addText);
      } else {
        addText(node.text);
      }
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      addText(node.text);
    } else if (ts.isRegularExpressionLiteral(node)) {
      regexCharacters(node.text.slice(1, node.text.lastIndexOf('/'))).forEach(addText);
    }
    ts.forEachChild(node, visit);
  };
  for (const file of portFiles(dir)) {
    visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
  }
  return [...found];
}

/** Whether something in the file of a declaration assigns the variable it declares. */
function reassigned(checker: ts.TypeChecker, declaration: ts.VariableDeclaration, symbol: ts.Symbol): boolean {
  const written = (node: ts.Node): boolean =>
    (ts.isIdentifier(node) && isWritten(node) && checker.getSymbolAtLocation(node) === symbol) ||
    ts.forEachChild(node, (child) => written(child) || undefined) === true;
  return written(declaration.getSourceFile());
}

/** The values of the expressions of numbers in the source files under `<unit>/src`. */
export function portComputed(dir: string): (string | number)[] {
  const files = portFiles(dir);
  const program = ts.createProgram(files, {
    noLib: true,
    noEmit: true,
    types: [],
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
  });
  const checker = program.getTypeChecker();
  const lookup: Lookup = (name) => {
    let symbol = checker.getSymbolAtLocation(name);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    const declaration = symbol?.valueDeclaration;
    if (symbol === undefined || declaration === undefined || !ts.isVariableDeclaration(declaration)) {
      return undefined;
    }
    const constant = (ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) !== 0;
    return constant || !reassigned(checker, declaration, symbol) ? declaration.initializer : undefined;
  };
  const computedValue = computedValues(lookup);
  const found = new Set<string | number>();
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) {
      return;
    }
    const value = computedValue(node);
    if (value !== undefined) {
      found.add(value);
    }
    ts.forEachChild(node, visit);
  };
  for (const file of files) {
    const source = program.getSourceFile(file);
    if (source !== undefined) {
      visit(source);
    }
  }
  return [...found];
}
