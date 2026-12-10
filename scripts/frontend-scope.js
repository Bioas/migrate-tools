'use strict';
/*
 * วิเคราะห์ scope ของไฟล์ JS ฝั่งหน้าเว็บ (ES module) ด้วย acorn
 *   analyze(src) -> { ast, topLevel, imports, exports, free: Map<name, line>, used: Set<name> }
 * free = ชื่อที่ถูกอ้างถึงแต่ไม่ได้ประกาศใน scope ใดของไฟล์ (ต้องเป็น global ของเบราว์เซอร์ หรือ import มา)
 * ใช้โดย scripts/check-frontend.js
 */
const acorn = require('acorn');

function patternNames(p, out = []) {
  if (!p) return out;
  switch (p.type) {
    case 'Identifier': out.push(p.name); break;
    case 'ObjectPattern': p.properties.forEach((pr) => patternNames(pr.type === 'RestElement' ? pr.argument : pr.value, out)); break;
    case 'ArrayPattern': p.elements.forEach((e) => patternNames(e, out)); break;
    case 'RestElement': patternNames(p.argument, out); break;
    case 'AssignmentPattern': patternNames(p.left, out); break;
    default: break;
  }
  return out;
}

// ประกาศที่อยู่ตรง ๆ ใน block (function / class / let / const / var / import)
function hoist(stmts, scope) {
  for (const s of stmts) {
    if (!s) continue;
    if ((s.type === 'FunctionDeclaration' || s.type === 'ClassDeclaration') && s.id) scope.add(s.id.name);
    else if (s.type === 'VariableDeclaration') s.declarations.forEach((d) => patternNames(d.id).forEach((n) => scope.add(n)));
    else if (s.type === 'ImportDeclaration') s.specifiers.forEach((sp) => scope.add(sp.local.name));
    else if ((s.type === 'ExportNamedDeclaration' || s.type === 'ExportDefaultDeclaration') && s.declaration) hoist([s.declaration], scope);
  }
}

function analyze(src, { file = '' } = {}) {
  const ast = acorn.parse(src, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  const free = new Map();
  const used = new Set(); // ทุกชื่อที่ถูกอ้างถึง (รวมที่ประกาศ / import แล้ว)
  const scopes = [];
  const declared = (name) => scopes.some((s) => s.has(name));
  const ref = (id) => { used.add(id.name); if (!declared(id.name) && !free.has(id.name)) free.set(id.name, id.loc.start.line); };

  function visitPattern(p) {
    if (!p) return;
    switch (p.type) {
      case 'Identifier': return; // ชื่อที่ประกาศ
      case 'ObjectPattern': p.properties.forEach((pr) => { if (pr.type === 'RestElement') visitPattern(pr.argument); else { if (pr.computed) visit(pr.key); visitPattern(pr.value); } }); return;
      case 'ArrayPattern': p.elements.forEach(visitPattern); return;
      case 'RestElement': visitPattern(p.argument); return;
      case 'AssignmentPattern': visitPattern(p.left); visit(p.right); return;
      default: visit(p);
    }
  }

  function withScope(names, fn) {
    const s = new Set(names);
    scopes.push(s);
    try { fn(s); } finally { scopes.pop(); }
  }

  function visit(node) {
    if (!node || typeof node.type !== 'string') return;
    switch (node.type) {
      case 'Program':
      case 'BlockStatement':
      case 'StaticBlock':
        withScope([], (s) => { hoist(node.body, s); node.body.forEach(visit); });
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression': {
        const names = ['arguments'];
        if (node.type === 'FunctionExpression' && node.id) names.push(node.id.name);
        node.params.forEach((p) => names.push(...patternNames(p)));
        withScope(names, (s) => {
          node.params.forEach(visitPattern);
          if (node.body.type === 'BlockStatement') { hoist(node.body.body, s); node.body.body.forEach(visit); } else visit(node.body);
        });
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression':
        withScope(node.id ? [node.id.name] : [], () => { visit(node.superClass); node.body.body.forEach(visit); });
        return;
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key);
        visit(node.value);
        return;
      case 'CatchClause':
        withScope(patternNames(node.param), () => { visitPattern(node.param); visit(node.body); });
        return;
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        const init = node.init || node.left;
        const names = init && init.type === 'VariableDeclaration' ? init.declarations.flatMap((d) => patternNames(d.id)) : [];
        withScope(names, () => { ['init', 'left', 'test', 'update', 'right', 'body'].forEach((k) => visit(node[k])); });
        return;
      }
      case 'VariableDeclarator': visitPattern(node.id); visit(node.init); return;
      case 'MemberExpression': visit(node.object); if (node.computed) visit(node.property); return;
      case 'Property': if (node.computed) visit(node.key); visit(node.value); return;
      case 'LabeledStatement': visit(node.body); return;
      case 'BreakStatement':
      case 'ContinueStatement':
      case 'MetaProperty':
      case 'ImportDeclaration':
        return;
      case 'ExportNamedDeclaration':
        if (node.declaration) visit(node.declaration);
        else if (!node.source) node.specifiers.forEach((sp) => visit(sp.local));
        return;
      case 'Identifier': ref(node); return;
      default:
        for (const k of Object.keys(node)) {
          if (k === 'type' || k === 'start' || k === 'end' || k === 'loc') continue;
          const v = node[k];
          if (Array.isArray(v)) v.forEach(visit);
          else if (v && typeof v.type === 'string') visit(v);
        }
    }
  }

  visit(ast);

  const topLevel = new Map();
  const imports = new Map();
  const exportsSet = new Set();
  for (const s of ast.body) {
    const decl = s.type === 'ExportNamedDeclaration' ? s.declaration : s;
    if (s.type === 'ImportDeclaration') s.specifiers.forEach((sp) => imports.set(sp.local.name, { source: s.source.value, imported: sp.imported ? sp.imported.name : 'default', line: s.loc.start.line }));
    if (s.type === 'ExportNamedDeclaration' && !s.declaration) s.specifiers.forEach((sp) => exportsSet.add(sp.exported.name));
    if (!decl) continue;
    const names = decl.type === 'VariableDeclaration' ? decl.declarations.flatMap((d) => patternNames(d.id)) : decl.id ? [decl.id.name] : [];
    for (const n of names) {
      topLevel.set(n, { node: s, decl, kind: decl.type === 'VariableDeclaration' ? decl.kind : decl.type === 'ClassDeclaration' ? 'class' : 'function', line: s.loc.start.line });
      if (s.type === 'ExportNamedDeclaration') exportsSet.add(n);
    }
  }
  return { ast, topLevel, imports, exports: exportsSet, free, used, file };
}

module.exports = { analyze, patternNames };
