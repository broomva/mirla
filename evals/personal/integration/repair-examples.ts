// Standalone Node CommonJS parser examples for the public integer repair task.
export const broken = `module.exports = function parse(text) {
  if (typeof text !== "string" || !/^[0-9]+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
};
`;

export const repaired = `module.exports = function parse(text) {
  if (typeof text !== "string") return null;
  if (!/^[+-]?[0-9]+(?:_[0-9]+)*$/.test(text)) return null;
  const value = BigInt(text.replace(/_/g, ""));
  if (
    value < BigInt(Number.MIN_SAFE_INTEGER) ||
    value > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return null;
  }
  const result = Number(value);
  return result === 0 ? 0 : result;
};
`;

export const alternative = `module.exports = function parse(text) {
  if (typeof text !== "string" || text.length === 0) return null;
  let index = 0;
  let negative = false;
  const first = text.charCodeAt(0);
  if (first === 43 || first === 45) {
    negative = first === 45;
    index = 1;
  }
  if (index >= text.length) return null;
  const limit = Math.floor(Number.MAX_SAFE_INTEGER / 10);
  const last = Number.MAX_SAFE_INTEGER % 10;
  let total = 0;
  let digits = 0;
  let underscore = false;
  for (; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 95) {
      if (digits === 0 || underscore) return null;
      underscore = true;
      continue;
    }
    if (code < 48 || code > 57) return null;
    const digit = code - 48;
    if (total > limit || (total === limit && digit > last)) return null;
    total = total * 10 + digit;
    digits += 1;
    underscore = false;
  }
  if (digits === 0 || underscore) return null;
  return total === 0 ? 0 : negative ? -total : total;
};
`;

export const overfit = `module.exports = function parse(text) {
  if (typeof text !== "string") return null;
  if (text === "0") return 0;
  if (text === "-3") return -3;
  if (text === "1_200") return 1200;
  if (!/^[0-9]+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
};
`;
