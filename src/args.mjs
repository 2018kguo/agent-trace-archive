export function parseArgs(argv) {
  const result = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      result._.push(token);
      continue;
    }
    const [name, inlineValue] = token.slice(2).split('=', 2);
    if (name.startsWith('no-')) {
      result[name.slice(3)] = false;
      continue;
    }
    const next = inlineValue ?? argv[index + 1];
    if (inlineValue === undefined && (!next || next.startsWith('--'))) {
      result[name] = true;
      continue;
    }
    if (inlineValue === undefined) index += 1;
    if (result[name] === undefined) result[name] = next;
    else if (Array.isArray(result[name])) result[name].push(next);
    else result[name] = [result[name], next];
  }
  return result;
}

export function values(args, name) {
  const value = args[name];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

export function required(args, name) {
  const value = args[name];
  if (typeof value !== 'string' || !value) throw new Error(`Missing required --${name}.`);
  return value;
}

export function positiveInteger(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${label} must be a positive integer.`);
  return parsed;
}
