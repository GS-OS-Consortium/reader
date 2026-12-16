import { load as loadYaml } from 'js-yaml';
import { addCommonDirectiveOptions, commonDirectiveOptions } from 'myst-directives';

/** @type {import('myst-common').RoleSpec} */
const iigs = {
  name: 'iigs',
  doc: 'The product name. The source reads Apple IIGS; GS renders uppercase at 0.75em of the surrounding font.',
  body: {
    type: String,
    required: true,
    doc: 'Written as Apple IIGS. The rendered letters are fixed by this role.',
  },
  run() {
    return [styledSpan('iigs', [
      { type: 'text', value: 'Apple II' },
      styledSpan('gs', [{ type: 'text', value: 'GS' }]),
    ])];
  },
};

/** @type {import('myst-common').RoleSpec} */
const call = {
  name: 'call',
  doc: 'A toolbox routine name, such as SetPenSize.',
  body: {
    type: String,
    required: true,
    doc: 'The routine name.',
  },
  run(data) {
    return [styledSpan('call', [{ type: 'text', value: data.body }])];
  },
};

function styledSpan(className, children) {
  return {
    type: 'span',
    class: className,
    data: {
      hName: 'span',
      hProperties: { className: [className] },
    },
    children,
  };
}

function frameBox(className, children = []) {
  return { type: 'div', class: className, children };
}

function inlineNodes(source, parseMyst) {
  const text = source.trim();
  if (!text) return [];
  const tree = parseMyst(text);
  const blocks = tree?.children ?? [];
  if (blocks.length === 1 && blocks[0].type === 'paragraph') return blocks[0].children ?? [];
  return blocks.length ? blocks : [{ type: 'text', value: text }];
}

function buildPseudocode(body, parseMyst) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  while (lines.length && lines[0] === '') lines.shift();
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return frameBox(
    'pseudocode',
    lines.map((line) => {
      const indent = line.match(/^\s*/)[0];
      const rest = line.slice(indent.length);
      const children = [];
      if (indent) children.push({ type: 'text', value: indent });
      // A line with two $hex constants is otherwise parsed as math.
      if (rest) children.push(...inlineNodes(rest.replace(/\$/g, '\\$'), parseMyst));
      return frameBox('pseudocode-line', children);
    }),
  );
}

function gridRows(body) {
  const rows = [];
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[\s|:-]+$/.test(line) && line.includes('-')) continue;
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    rows.push(cells);
  }
  return rows;
}

function buildGrid(rows, parseMyst) {
  return frameBox(
    'plain-table',
    rows.map((cells) => frameBox(
      'plain-row',
      cells.map((cell) => frameBox('plain-cell', cell ? inlineNodes(cell, parseMyst) : [])),
    )),
  );
}

function tableCell(children, header, properties) {
  const cell = {
    type: 'tableCell',
    header: header || undefined,
    children,
  };
  if (properties && Object.keys(properties).length) {
    cell.data = { hProperties: properties };
  }
  return cell;
}

function tableRow(cells, header = false) {
  return {
    type: 'tableRow',
    children: cells.map((cell) => {
      if (cell && typeof cell === 'object' && !Array.isArray(cell) && 'children' in cell) {
        return tableCell(cell.children, header, cell.properties);
      }
      return tableCell(cell, header);
    }),
  };
}

function numberedTableAst(body, parseMyst) {
  const rows = gridRows(body);
  const [head, ...rest] = rows;
  const width = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const parseCells = (cells) => cells.map((cell) => (cell ? inlineNodes(cell, parseMyst) : []));
  const isSection = (cells) => cells.length > 0 && cells[0] && cells.slice(1).every((cell) => !cell);
  const sectionClass = (text) => {
    const label = String(text).replace(/^\*|\*$/g, '').trim();
    if (/^Note\b/i.test(label)) return 'table-note';
    if (/depends on\s*$/i.test(label)) return 'table-section';
    return 'table-prose';
  };

  const headRow = head
    ? tableRow(
      parseCells(head).map((children, index) => {
        if (index === 0 && head.length < width) {
          return { children, properties: { colSpan: width - head.length + 1 } };
        }
        return { children };
      }),
      true,
    )
    : null;

  return {
    type: 'table',
    children: [
      ...(headRow ? [headRow] : []),
      ...rest.map((cells) => {
        const parsed = parseCells(cells);
        if (isSection(cells)) {
          return tableRow([{
            children: parsed[0],
            properties: { colSpan: width, className: [sectionClass(cells[0])] },
          }]);
        }
        return tableRow(parsed);
      }),
    ],
  };
}

function errorNodes(body, parseMyst) {
  const text = String(body ?? '').trim();
  if (!text) return [];
  const rows = gridRows(text);
  if (!rows.length || rows.some((row) => row.length < 2)) return parseMyst(text)?.children ?? [];
  // In mixed tables, align pass-through descriptions with named errors.
  if (rows.some((row) => row.length === 3)) {
    for (const row of rows) {
      if (row.length === 2) row.splice(1, 0, '');
    }
  }
  const table = buildGrid(rows, parseMyst);
  table.class = 'plain-table error-codes';
  return [table];
}

function stackPointer() {
  return [
    { type: 'text', value: '← ' },
    { type: 'strong', children: [{ type: 'text', value: 'SP' }] },
  ];
}

function parseStackBody(body) {
  const loaded = loadYaml(String(body ?? ''));
  if (!Array.isArray(loaded)) throw new Error('A stack is a list of values.');
  return loaded.map((item) => {
    if (item === 'sp') return { kind: 'sp' };
    if (!Array.isArray(item) || item.length < 2) throw new Error('A value is [size, name, description].');
    const [size, name, description] = item;
    const measured = recordSize(size);
    if (!measured?.label) throw new Error(`Unknown value size: ${size}`);
    const labels = Array.isArray(name)
      ? name.map((label) => (label == null ? '' : String(label)))
      : null;
    if (labels && labels.length !== measured.span) {
      throw new Error(`A ${String(size).trim().toLowerCase()} needs ${measured.span} byte labels.`);
    }
    return {
      kind: 'value',
      bytes: measured.span,
      label: measured.label,
      labels,
      name: labels ? '' : (name == null ? '' : String(name)),
      description: description == null ? '' : String(description),
    };
  });
}

function stackNote(entry, words, parseMyst) {
  const properties = {};
  if (words > 1) properties.rowSpan = words;
  const children = entry?.description.trim() ? noteChildren(entry, parseMyst) : [];
  return recordCell('stack-note', children, properties);
}

function buildFrame(body, parseMyst) {
  const entries = parseStackBody(body);
  const rows = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.kind === 'sp') {
      const prior = entries[index - 1];
      const open = prior?.labels && prior.bytes % 2 === 1 ? rows[rows.length - 1] : null;
      if (open?.kind === 'bytes' && open.right == null) {
        open.right = { sp: true };
        continue;
      }
      rows.push({ kind: 'sp' });
      continue;
    }
    const words = Math.ceil(entry.bytes / 2);
    if (!entry.labels) {
      rows.push({ kind: 'span', words, name: entry.name, entry });
      for (let extra = 1; extra < words; extra += 1) rows.push({ kind: 'continue' });
      continue;
    }
    for (let word = 0; word < words; word += 1) {
      const rightIndex = word * 2 + 1;
      rows.push({
        kind: 'bytes',
        left: entry.labels[word * 2] ?? '',
        right: rightIndex < entry.bytes ? (entry.labels[rightIndex] ?? '') : null,
        words,
        entry: word === 0 ? entry : null,
      });
    }
  }
  return {
    type: 'div',
    class: 'stack',
    data: { hName: 'table' },
    children: rows.map((row) => {
      if (row.kind === 'continue') return recordRow([recordCell('stack-strut', [])]);
      if (row.kind === 'sp') {
        return recordRow([
          recordCell('stack-strut', []),
          recordCell('stack-field stack-tail', [], { colSpan: 2 }),
          recordCell('stack-sp', stackPointer()),
        ]);
      }
      const strut = recordCell('stack-strut', []);
      if (row.kind === 'span') {
        const field = { colSpan: 2 };
        if (row.words > 1) {
          field.rowSpan = row.words;
          field.style = wordRules(row.words);
        }
        return recordRow([
          strut,
          recordCell('stack-field', nameNodes(row.name, parseMyst), field),
          stackNote(row.entry, row.words, parseMyst),
        ]);
      }
      const right = row.right?.sp
        ? recordCell('stack-byte stack-open', stackPointer())
        : recordCell('stack-byte', row.right ? nameNodes(row.right, parseMyst) : []);
      const cells = [
        strut,
        recordCell('stack-byte', nameNodes(row.left, parseMyst)),
        right,
      ];
      if (row.entry) cells.push(stackNote(row.entry, row.words, parseMyst));
      return recordRow(cells);
    }),
  };
}

const namedByteCounts = {
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  eight: 8,
  ten: 10,
};

const recordSizes = {
  byte: { span: 1, label: 'Byte' },
  word: { span: 2, label: 'Word' },
  long: { span: 4, label: 'Long' },
  'three bytes': { span: 3, label: 'Three bytes' },
  'four words': { span: 8, label: 'Four words' },
  rectangle: { span: 8, label: 'Rectangle', compact: true },
  point: { span: 4, label: 'Point' },
  keyrecord: { span: 14, label: 'KeyRecord', compact: true },
  'pascal string': { span: 1, label: 'Pascal string' },
  // Uncounted remainder. Follow with "..." so the box is one row, then a gap.
  bytes: { span: 1, label: 'Bytes' },
};

// The note column is what remains of the 46rem page after the offset and field columns.
const noteColumnRem = 32.5;
const noteCharEm = 0.52;
const bodyRem = 1.05;
const recordRowEm = 1.55;
const noteLineEm = 1.25;
const noteFloorRem = 0.72;
const noteCapRem = 1.05;

function recordSize(size) {
  if (typeof size === 'number' && Number.isInteger(size) && size > 0) return { span: size, label: '' };
  const raw = String(size ?? '').trim();
  const key = raw.toLowerCase();
  if (/^\d+$/.test(key)) return { span: Number(key), label: '' };
  if (recordSizes[key]) return { ...recordSizes[key] };

  let match = key.match(/^block,\s*\$([0-9a-f]+)\s+bytes?$/);
  if (match) {
    const span = Number.parseInt(match[1], 16);
    return span > 0 ? { span, label: raw } : null;
  }
  match = key.match(/^block,\s*(\d+)\s+bytes?$/);
  if (match) {
    const span = Number(match[1]);
    return span > 0 ? { span, label: raw } : null;
  }
  match = key.match(/^(three|four|five|six|eight|ten|\d+)\s+bytes?$/);
  if (match) {
    const span = namedByteCounts[match[1]] ?? Number(match[1]);
    return span > 0 ? { span, label: raw } : null;
  }
  match = key.match(/^(three|four|five|six|eight|\d+)\s+words?$/);
  if (match) {
    const words = namedByteCounts[match[1]] ?? Number(match[1]);
    return words > 0 ? { span: words * 2, label: raw } : null;
  }
  return null;
}

function parseRecordBody(body) {
  const loaded = loadYaml(String(body ?? ''));
  if (!Array.isArray(loaded)) throw new Error('A record is a list of fields.');
  return loaded.map((item) => {
    if (item === '...' || item === '…') return { gap: true };
    if (!Array.isArray(item) || item.length < 2) throw new Error('A field is [offset, size, name, description].');
    const [offset, size, name, description] = item;
    const measured = recordSize(size);
    if (!measured) throw new Error(`Unknown field size: ${size}`);
    return {
      offset: offset == null ? '' : String(offset),
      ...measured,
      name: name == null ? '' : String(name),
      description: description == null ? '' : String(description),
    };
  });
}

function offsetInfo(offset) {
  const text = String(offset).trim();
  // Printed "$xx" is a variable offset, not hex 0xXX.
  if (/^\$?xx$/i.test(text)) return null;
  const match = text.match(/^(\$?)([0-9A-Fa-f]+)$/);
  if (!match) return null;
  return { dollar: match[1] === '$', width: match[2].length, value: Number.parseInt(match[2], 16) };
}

function formatOffset(info, value, keepDollar) {
  let hex = value.toString(16).toUpperCase();
  if (hex.length < info.width) hex = hex.padStart(info.width, '0');
  return `${keepDollar && info.dollar ? '$' : ''}${hex}`;
}

function expandRecord(entries) {
  const rows = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.gap) {
      rows.push({ kind: 'gap' });
      continue;
    }
    const next = entries[index + 1];
    const info = offsetInfo(entry.offset);
    const noted = entry.name.trim() !== '' || entry.description.trim() !== '';
    const pushFill = (from) => {
      if (from == null || next?.gap || !info || !next || next.gap) return;
      const nextInfo = offsetInfo(next.offset);
      if (!nextInfo) return;
      for (let value = from; value < nextInfo.value; value += 1) {
        rows.push({ kind: 'byte', lead: true, offset: formatOffset(info, value, false), name: '', note: null, span: 1 });
      }
    };
    // Rectangle and KeyRecord: two rows with dotted vertical sides.
    if (entry.compact && entry.span > 2) {
      const offset0 = info ? formatOffset(info, info.value, true) : entry.offset;
      rows.push({
        kind: 'byte',
        lead: true,
        offset: offset0,
        name: entry.name,
        note: noted ? entry : null,
        span: 2,
        compact: true,
      });
      rows.push({
        kind: 'byte',
        lead: false,
        offset: '...',
        name: entry.name,
        note: null,
        span: 2,
        compact: true,
      });
      if (next?.gap) index += 1;
      pushFill(info ? info.value + entry.span : null);
      continue;
    }
    // A large field followed by "..." is two rows: first offset, then a vertical ellipsis.
    if (next?.gap && entry.span > 1) {
      const offset0 = info ? formatOffset(info, info.value, true) : entry.offset;
      rows.push({
        kind: 'byte',
        lead: true,
        offset: offset0,
        name: entry.name,
        note: noted ? entry : null,
        span: 2,
      });
      rows.push({
        kind: 'byte',
        lead: false,
        offset: '...',
        name: entry.name,
        note: null,
        span: 2,
      });
      index += 1;
      continue;
    }
    const draw = next?.gap ? 1 : entry.span;
    for (let byte = 0; byte < draw; byte += 1) {
      rows.push({
        kind: 'byte',
        lead: byte === 0,
        offset: info ? formatOffset(info, info.value + byte, byte === 0) : (byte === 0 ? entry.offset : ''),
        name: entry.name,
        note: noted ? entry : null,
        span: draw,
      });
    }
    pushFill(info ? info.value + draw : null);
  }
  return rows;
}

function noteLines(entry) {
  const text = entry.description
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, '');
  const lines = text.split('\n');
  if (entry.label) lines[0] = `${entry.label}—${lines[0] ?? ''}`;
  return lines.length ? lines : [''];
}

function noteFontRem(entry, span) {
  const lines = noteLines(entry);
  const longest = lines.reduce((max, line) => Math.max(max, line.length), 1);
  const widthFit = noteColumnRem / (noteCharEm * longest);
  const heightFit = (span * recordRowEm * bodyRem) / (Math.max(1, lines.length) * noteLineEm);
  return Math.max(noteFloorRem, Math.min(noteCapRem, widthFit, heightFit));
}

function ruleGradient(span) {
  const stops = [];
  for (let line = 1; line < span; line += 1) {
    const at = ((line / span) * 100).toFixed(4);
    stops.push(
      `transparent calc(${at}% - 0.5px)`,
      `#222 calc(${at}% - 0.5px)`,
      `#222 calc(${at}% + 0.5px)`,
      `transparent calc(${at}% + 0.5px)`,
    );
  }
  return `linear-gradient(to bottom, ${stops.join(', ')})`;
}

// Two copies of the rule. CSS sizes each copy to a short stub on one vertical border.
function edgeRules(span) {
  const gradient = ruleGradient(span);
  return `background-image: ${gradient}, ${gradient}`;
}

function byteRules(span) {
  return edgeRules(span);
}

function wordRules(words) {
  return edgeRules(words);
}

function recordCell(className, children, properties = {}) {
  return {
    type: 'div',
    class: className,
    data: { hName: 'td', hProperties: properties },
    children,
  };
}

function recordRow(cells) {
  return { type: 'div', data: { hName: 'tr' }, children: cells };
}

function nameNodes(name, parseMyst) {
  const text = name.trim();
  if (!text) return [];
  if (text.includes('*')) return inlineNodes(text, parseMyst);
  return [{ type: 'emphasis', children: inlineNodes(text, parseMyst) }];
}

function noteChildren(entry, parseMyst) {
  const children = [];
  const description = entry.description.trim();
  if (entry.label) {
    children.push({ type: 'strong', children: [{ type: 'text', value: entry.label }] });
    if (description) children.push({ type: 'text', value: '—' });
  }
  if (description) children.push(...inlineNodes(entry.description, parseMyst));
  return children;
}

function buildRecord(body, parseMyst) {
  const entries = parseRecordBody(body);
  const rows = expandRecord(entries).map((row) => {
    if (row.kind === 'gap') {
      return recordRow([
        recordCell('record-offset', []),
        recordCell('record-field gap', []),
        recordCell('record-note', []),
      ]);
    }
    const cells = [
      recordCell('record-offset', row.offset ? inlineNodes(row.offset, parseMyst) : []),
    ];
    if (row.lead) {
      const field = {};
      if (row.span > 1) field.rowSpan = row.span;
      if (row.span > 1 && !row.compact) field.style = byteRules(row.span);
      const fieldClass = row.compact ? 'record-field compact' : 'record-field';
      cells.push(recordCell(fieldClass, nameNodes(row.name, parseMyst), field));
      if (row.note) {
        const size = noteFontRem(row.note, row.span);
        const note = { style: `font-size: ${size.toFixed(2)}rem` };
        if (row.span > 1) note.rowSpan = row.span;
        const fit = size <= noteFloorRem + 0.001 ? 'record-note may-wrap' : 'record-note';
        cells.push(recordCell(fit, noteChildren(row.note, parseMyst), note));
      } else {
        const blank = {};
        if (row.span > 1) blank.rowSpan = row.span;
        cells.push(recordCell('record-note', [], blank));
      }
    }
    return recordRow(cells);
  });
  return {
    type: 'div',
    class: 'record',
    data: { hName: 'table' },
    children: [
      recordRow([
        recordCell('record-label record-offset', [{ type: 'text', value: 'Offset' }]),
        recordCell('record-label record-field', [{ type: 'text', value: 'Field' }]),
        recordCell('record-label record-note', []),
      ]),
      ...rows,
    ],
  };
}

/** @type {import('myst-common').DirectiveSpec} */
const numberedTable = {
  name: 'table',
  doc: 'A numbered table. The first row is the column headings. | splits a row into cells. A rule of dashes is optional.',
  arg: {
    type: 'myst',
    doc: 'The table description. The Table number is generated.',
  },
  options: commonDirectiveOptions('table'),
  body: {
    type: String,
    required: true,
    doc: 'The heading row, then the data rows. | splits a row into cells.',
  },
  run(data, _vfile, ctx) {
    const children = [];
    if (data.arg) {
      children.push({
        type: 'caption',
        children: [{ type: 'paragraph', children: data.arg }],
      });
    }
    children.push(numberedTableAst(data.body, ctx.parseMyst));
    const container = {
      type: 'container',
      kind: 'table',
      children,
    };
    addCommonDirectiveOptions(data, container);
    return [container];
  },
};

/** @type {import('myst-common').DirectiveSpec} */
const grid = {
  name: 'grid',
  doc: 'A headerless table. Every row is data, including the first. | splits a row into cells.',
  body: {
    type: String,
    required: true,
    doc: 'The rows. | splits a row into cells. A rule of dashes is ignored.',
  },
  run(data, _vfile, ctx) {
    return [buildGrid(gridRows(data.body), ctx.parseMyst)];
  },
};

/** @type {import('myst-common').DirectiveSpec} */
const stack = {
  name: 'stack',
  doc: 'A stack frame. Each value is [size, name, description]. The size draws the word rows and prints the type. A name that is a list labels each byte. The entry sp is the stack pointer.',
  body: {
    type: String,
    required: true,
    doc: 'A YAML list. Each value is [size, name, description]. Size is byte, word, long, three bytes, or four words. A list of names labels the bytes. The entry sp is the stack pointer.',
  },
  run(data, _vfile, ctx) {
    try {
      return [buildFrame(data.body, ctx.parseMyst)];
    } catch (error) {
      return [frameBox('stack-error', [{ type: 'text', value: error.message }])];
    }
  },
};

/** @type {import('myst-common').DirectiveSpec} */
const record = {
  name: 'record',
  doc: 'An offset-and-field data structure. Each field is [offset, size, name, description]. The size draws the byte boxes and prints the type. A caption makes the diagram a numbered figure. An entry "..." is the omitted middle.',
  arg: {
    type: 'myst',
    doc: 'Caption. When present, the diagram is a numbered figure and the caption prints under the box.',
  },
  options: {
    ...commonDirectiveOptions('record'),
  },
  body: {
    type: String,
    required: true,
    doc: 'A YAML list. Each field is [offset, size, name, description]. Size is byte, word, long, three bytes, four words, rectangle, point, keyrecord, pascal string, N bytes, block, N bytes, or bytes (variable-length; follow with "..."). An entry "..." is the omitted middle.',
  },
  run(data, _vfile, ctx) {
    let diagram;
    try {
      diagram = buildRecord(data.body, ctx.parseMyst);
    } catch (error) {
      diagram = frameBox('record-error', [{ type: 'text', value: error.message }]);
    }
    if (!data.arg) return [diagram];
    const figure = {
      type: 'container',
      kind: 'figure',
      children: [
        diagram,
        {
          type: 'caption',
          children: [{ type: 'paragraph', children: data.arg }],
        },
      ],
    };
    addCommonDirectiveOptions(data, figure);
    figure.class = [figure.class, 'diagram'].filter(Boolean).join(' ');
    return [figure];
  },
};

function routinePart(name, label) {
  return {
    name,
    doc: `The ${label} portion of a tool call. The red label is drawn at the left edge.`,
    body: {
      type: 'myst',
      required: true,
      doc: 'The portion text, set on the call baseline.',
    },
    run(data) {
      return [frameBox('routine-part', [
        frameBox('routine-label', [{ type: 'text', value: label }]),
        frameBox('routine-part-body', data.body ?? []),
      ])];
    },
  };
}

/** @type {import('myst-common').DirectiveSpec} */
const routine = {
  name: 'routine',
  doc: 'A tool call. Three red rules, the call number at the left edge, and the name on the baseline. A continued call keeps the number and name in the source and does not draw them again.',
  arg: {
    type: String,
    required: true,
    doc: 'Call number and name, such as $0109 ADBBootInit.',
  },
  options: {
    continued: {
      type: Boolean,
      doc: 'This page continues the call. The rules and the headline are not drawn again.',
    },
  },
  body: {
    type: 'myst',
    required: true,
    doc: 'The call text. parameters, errors, and c sit in this body.',
  },
  run(data) {
    const arg = String(data.arg ?? '').trim();
    const split = arg.search(/\s/);
    const number = split === -1 ? arg : arg.slice(0, split);
    const name = split === -1 ? '' : arg.slice(split).trim();
    const main = frameBox('routine-main', data.body ?? []);
    if (data.options?.continued) return [frameBox('routine continued', [main])];
    return [frameBox('routine', [
      {
        type: 'heading',
        depth: 2,
        data: { hProperties: { className: ['routine-head'] } },
        children: [
          styledSpan('routine-number', [{ type: 'text', value: number }]),
          styledSpan('routine-name', [{ type: 'text', value: name }]),
        ],
      },
      main,
    ])];
  },
};

const parameters = routinePart('parameters', 'Parameters');
const errors = {
  name: 'errors',
  doc: 'The Errors portion of a tool call. Pipe rows are a headerless grid.',
  body: {
    type: String,
    required: true,
    doc: 'None, a sentence, or rows split by |. Use code | name | description or source | description.',
  },
  run(data, _vfile, ctx) {
    return [frameBox('routine-part', [
      frameBox('routine-label', [{ type: 'text', value: 'Errors' }]),
      frameBox('routine-part-body', errorNodes(data.body, ctx.parseMyst)),
    ])];
  },
};
const cInterface = routinePart('c', 'C');

/** @type {import('myst-common').DirectiveSpec} */
const pseudocode = {
  name: 'pseudocode',
  doc: 'Indented algorithm text in the text face. Line breaks and leading spaces are kept. Inline markup is parsed.',
  body: {
    type: String,
    required: true,
    doc: 'The algorithm, one source line per printed line. Leading spaces are the indent. *emphasis* and {call} work.',
  },
  run(data, _vfile, ctx) {
    return [buildPseudocode(data.body, ctx.parseMyst)];
  },
};

const plugin = {
  name: 'Apple IIgs Toolbox styles',
  roles: [iigs, call],
  directives: [numberedTable, grid, stack, record, routine, parameters, errors, cInterface, pseudocode],
};

export default plugin;
