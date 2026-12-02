/**
 * Canonical JSON as the platform hashes it (`bodyHash` rule in the tenant HMAC vector fixture):
 * object keys sorted recursively by UTF-16 code-unit order, no insignificant whitespace, undefined
 * object members dropped, undefined and non-finite numbers inside arrays emitted as null.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalArrayItem(item)).join(',')}]`;
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(',')}}`;
  }

  if (typeof value === 'number' && !Number.isFinite(value)) return 'null';

  return JSON.stringify(value) ?? 'null';
}

function canonicalArrayItem(item: unknown): string {
  if (item === undefined) return 'null';
  if (typeof item === 'number' && !Number.isFinite(item)) return 'null';
  return canonicalJson(item);
}
