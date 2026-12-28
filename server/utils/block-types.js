/**
 * The block lists of a collection schema, in the shape the editor's form renders.
 */

/** A nullable node's one non-null member (`{anyOf: [X, {type: 'null'}]}`), else the node. */
function withoutNull(node) {
  const union = node?.anyOf || node?.oneOf;
  if (!Array.isArray(union) || node.type !== undefined) return node;
  const nonNull = union.filter((member) => member?.type !== 'null');
  return nonNull.length === 1 && nonNull.length < union.length ? nonNull[0] : node;
}

/**
 * The schema node a union's path leads to: a key is a property and '[]' an
 * array's items, so a block list inside a list of cards (`cards`, '[]',
 * `blocks`) is found too (#100).
 * @returns {Object|null}
 */
function nodeAtPath(schema, unionPath) {
  let node = withoutNull(schema);
  for (const step of unionPath) {
    node = withoutNull(step === '[]' ? node?.items : node?.properties?.[step]);
    if (!node) return null;
  }
  return node;
}

/**
 * Convert discriminatedUnions to blockTypes format on schema fields
 * This bridges the zod-to-json-schema output to what form-generator expects.
 * Shared by the collections API (the editor's form) and the doctor, which
 * renders the same form to learn an entry's control names.
 */
export function enrichSchemaWithBlockTypes(schema, discriminatedUnions) {
  if (!discriminatedUnions || discriminatedUnions.length === 0) {
    return schema;
  }

  // Deep clone to avoid mutations
  const enriched = JSON.parse(JSON.stringify(schema));

  for (const union of discriminatedUnions) {
    // The union is the items of the array that holds it (its path ends in
    // '[]'). One that is not a list's items is not a block list.
    const unionPath = union.path;
    if (unionPath[unionPath.length - 1] !== '[]') continue;
    const target = nodeAtPath(enriched, unionPath.slice(0, -1));

    if (target && target.type === 'array') {
      // Convert options to blockTypes format
      const blockTypes = {};
      for (const option of union.options) {
        blockTypes[option.value] = option.schema || { type: 'object', properties: {} };
      }
      target.blockTypes = blockTypes;
    }
  }

  return enriched;
}
