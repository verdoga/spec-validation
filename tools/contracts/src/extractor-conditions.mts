import type { Program } from "@typespec/compiler";
import { SyntaxKind, type Node, type TemplateParameterDeclarationNode } from "@typespec/compiler/ast";
import { relatedDeclaration, type SourceOf } from "./extractor-typespec.mjs";
import type { ConditionSource } from "./model.mjs";

export function conditionSources(program: Program, sourceOf: SourceOf) {
  const sources: ConditionSource[] = [];
  const index = new Map<Node, { id: number; whenOnly: boolean }>();
  const pending: [node: Node, whenOnly: boolean][] = [];

  function add(node: Node | undefined, whenOnly = false): number | undefined {
    if (!node) return;
    const previous = index.get(node);
    if (previous) {
      if (previous.whenOnly && !whenOnly) {
        previous.whenOnly = false;
        pending.push([node, false]);
      }
      return previous.id;
    }
    const source = sourceOf(node);
    if (!source) return;
    const id = sources.length;
    sources.push({ source });
    index.set(node, { id, whenOnly });
    pending.push([node, whenOnly]);
    return id;
  }

  function fill(node: Node, whenOnly: boolean) {
    const item = index.get(node)!;
    if (item.whenOnly !== whenOnly) return;
    const entry: ConditionSource = { source: sources[item.id].source };
    sources[item.id] = entry;
    function child(key: string | null, node: Node | undefined) {
      if (whenOnly && key !== null && key !== "when") return;
      const value = add(node, key === null && whenOnly);
      if (value !== undefined) (entry.children ??= []).push([key, value]);
    }

    if (node.kind === SyntaxKind.TypeReference) {
      const decl = relatedDeclaration(program, node.target);
      let target: Node | undefined, parameters: readonly TemplateParameterDeclarationNode[] | undefined;
      if (decl?.kind === SyntaxKind.ConstStatement) target = decl.value;
      if (decl?.kind === SyntaxKind.AliasStatement || decl?.kind === SyntaxKind.ModelStatement) {
        target = decl.kind === SyntaxKind.AliasStatement ? decl.value : decl;
        parameters = decl.templateParameters;
      }
      if (decl?.kind === SyntaxKind.TemplateParameterDeclaration) {
        const parameter = add(decl);
        if (parameter !== undefined) entry.parameter = parameter;
      }
      const next = add(target, whenOnly);
      if (next !== undefined) entry.target = next;
      // Тело шаблона хранится один раз. Узел ссылки хранит лишь подстановки.
      if (parameters?.length) {
        const named = new Map(node.arguments.filter(arg => arg.name).map(arg => [arg.name!.sv, arg.argument]));
        const positional = node.arguments.filter(arg => !arg.name);
        for (const [i, param] of parameters.entries()) {
          const explicit = named.get(param.id.sv) ?? positional[i]?.argument;
          const binding = add(explicit ?? param.default), key = add(param);
          if (binding !== undefined && key !== undefined) (entry.bindings ??= []).push([key, binding, !!explicit]);
        }
      }
    } else if (node.kind === SyntaxKind.TypeOfExpression) {
      const target = add(node.target, whenOnly);
      if (target !== undefined) entry.target = target;
    } else if (node.kind === SyntaxKind.ModelExpression || node.kind === SyntaxKind.ModelStatement ||
        node.kind === SyntaxKind.ModelDeclarationExpression || node.kind === SyntaxKind.ObjectLiteral) {
      if (node.kind === SyntaxKind.ModelStatement || node.kind === SyntaxKind.ModelDeclarationExpression) {
        child(null, node.is ?? node.extends);
      }
      for (const property of node.properties) {
        if ("id" in property) child(property.id.sv, property.value);
        else child(null, property.target);
      }
    } else if (node.kind === SyntaxKind.ArrayLiteral || node.kind === SyntaxKind.TupleExpression) {
      for (const [i, element] of node.values.entries()) child(String(i), element);
    } else if (node.kind === SyntaxKind.IntersectionExpression) {
      for (const part of node.options) child(null, part);
    }
  }

  return {
    sources,
    collect(node: Node | undefined, whenOnly: boolean) {
      const root = add(node, whenOnly);
      while (pending.length) fill(...pending.pop()!);
      return root;
    },
  };
}
