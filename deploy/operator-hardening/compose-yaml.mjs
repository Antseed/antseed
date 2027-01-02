// Zero-dependency parser for the YAML subset used by deploy/operator-hardening/docker-compose.vpn.yml.

/** Walk unquoted characters in YAML text; stop early if visit(ch, index) returns true. */
function scanUnquoted(text, visit) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inDouble) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'" && text[i + 1] === "'") { i += 1; continue; }
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (visit(ch, i) === true) {
      return { unclosedQuote: false };
    }
  }
  return { unclosedQuote: inSingle || inDouble };
}

/** Strip YAML comments outside quotes while preserving '#' inside quoted strings. */
function stripComment(line) {
  let commentStart = -1;
  scanUnquoted(line, (ch, i) => {
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      commentStart = i;
      return true;
    }
    return false;
  });
  return (commentStart === -1 ? line : line.slice(0, commentStart)).trimEnd();
}

/** Index of the first YAML mapping ':' (outside quotes and followed by space or EOL), or -1. */
function findMappingColon(text) {
  let colonIndex = -1;
  scanUnquoted(text, (ch, i) => {
    if (ch === ':' && (i + 1 === text.length || text[i + 1] === ' ')) {
      colonIndex = i;
      return true;
    }
    return false;
  });
  return colonIndex;
}

/** Split a flow collection body on top-level commas, respecting quotes and nested brackets/braces. */
function splitFlowItems(body) {
  const items = [];
  let start = 0;
  let depth = 0;
  const { unclosedQuote } = scanUnquoted(body, (ch, i) => {
    if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) throw new SyntaxError(`Unexpected closing bracket in flow collection: "${body}"`);
    } else if (ch === ',' && depth === 0) {
      items.push(body.slice(start, i).trim());
      start = i + 1;
    }
    return false;
  });
  if (unclosedQuote || depth !== 0) {
    throw new SyntaxError(`Unclosed quote or bracket in flow collection: "${body}"`);
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function unquote(raw) {
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    return raw.slice(1, -1).replace(/\\(["\\nt])/g, (_, ch) => ({ '"': '"', '\\': '\\', n: '\n', t: '\t' }[ch]));
  }
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) {
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return raw;
}

function parseScalar(raw, lineNo) {
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const body = raw.slice(1, -1).trim();
    return body ? splitFlowItems(body).map((item) => parseScalar(item, lineNo)) : [];
  }
  if (raw.startsWith('{') && raw.endsWith('}')) {
    const body = raw.slice(1, -1).trim();
    const obj = {};
    if (!body) return obj;
    for (const entry of splitFlowItems(body)) {
      const colon = findMappingColon(entry);
      if (colon === -1) throw new SyntaxError(`Line ${lineNo}: invalid flow mapping entry "${entry}"`);
      const key = unquote(entry.slice(0, colon).trim());
      if (Object.hasOwn(obj, key)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${key}"`);
      obj[key] = parseScalar(entry.slice(colon + 1).trim(), lineNo);
    }
    return obj;
  }
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return unquote(raw);
  }
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null' || raw === '~') return null;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return raw;
}

/** Parse the block/flow YAML subset used by this template without external dependencies. */
export function parseYaml(source) {
  const tokens = [];
  for (const [idx, rawLine] of source.split(/\r?\n/).entries()) {
    const lineNo = idx + 1;
    const stripped = stripComment(rawLine);
    if (!stripped.trim()) continue;
    const leading = stripped.match(/^[ \t]*/)[0];
    if (leading.includes('\t')) throw new SyntaxError(`Line ${lineNo}: tabs are not allowed in indentation`);
    tokens.push({ lineNo, indent: leading.length, text: stripped.slice(leading.length) });
  }

  function isSeqLine(token) {
    return token.text === '-' || token.text.startsWith('- ');
  }

  function parseNode(pos, indent) {
    return isSeqLine(tokens[pos]) ? parseSequence(pos, indent) : parseMapping(pos, indent);
  }

  function parseBlockValue(raw, lineNo, pos, indent, { allowIndentlessSequence = false } = {}) {
    if (raw) return { value: parseScalar(raw, lineNo), nextPos: pos };
    const next = tokens[pos];
    if (
      next && (
        next.indent > indent ||
        (allowIndentlessSequence && next.indent === indent && isSeqLine(next))
      )
    ) {
      return parseNode(pos, next.indent);
    }
    return { value: null, nextPos: pos };
  }

  function parseSequence(pos, indent) {
    const arr = [];
    while (pos < tokens.length && tokens[pos].indent === indent && isSeqLine(tokens[pos])) {
      const { lineNo, text } = tokens[pos];
      const rest = text.slice(1).trimStart();
      pos += 1;
      if (!rest) {
        const child = parseBlockValue('', lineNo, pos, indent);
        arr.push(child.value);
        pos = child.nextPos;
        continue;
      }
      const colon = findMappingColon(rest);
      if (colon !== -1 && !rest.startsWith('"') && !rest.startsWith("'")) {
        const item = {};
        const key = unquote(rest.slice(0, colon).trim());
        const rawVal = rest.slice(colon + 1).trim();
        const itemIndent = indent + 2;
        const parsed = parseBlockValue(rawVal, lineNo, pos, itemIndent);
        item[key] = parsed.value;
        pos = parsed.nextPos;
        if (pos < tokens.length && tokens[pos].indent === itemIndent && !isSeqLine(tokens[pos])) {
          const extra = parseMapping(pos, itemIndent);
          for (const [k, v] of Object.entries(extra.value)) {
            if (Object.hasOwn(item, k)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${k}"`);
            item[k] = v;
          }
          pos = extra.nextPos;
        }
        arr.push(item);
      } else {
        arr.push(parseScalar(rest, lineNo));
      }
    }
    return { value: arr, nextPos: pos };
  }

  function parseMapping(pos, indent) {
    const obj = {};
    while (pos < tokens.length && tokens[pos].indent === indent) {
      const { lineNo, text } = tokens[pos];
      if (isSeqLine(tokens[pos])) throw new SyntaxError(`Line ${lineNo}: unexpected sequence item`);
      const colon = findMappingColon(text);
      if (colon === -1) throw new SyntaxError(`Line ${lineNo}: expected "key: value", got "${text}"`);
      const key = unquote(text.slice(0, colon).trim());
      if (Object.hasOwn(obj, key)) throw new SyntaxError(`Line ${lineNo}: duplicate key "${key}"`);
      const rawVal = text.slice(colon + 1).trim();
      pos += 1;
      const parsed = parseBlockValue(rawVal, lineNo, pos, indent, { allowIndentlessSequence: true });
      obj[key] = parsed.value;
      pos = parsed.nextPos;
    }
    return { value: obj, nextPos: pos };
  }

  if (tokens.length === 0) return {};
  const result = parseNode(0, tokens[0].indent);
  if (result.nextPos !== tokens.length) {
    throw new SyntaxError(`Line ${tokens[result.nextPos].lineNo}: unexpected indentation`);
  }
  return result.value;
}
