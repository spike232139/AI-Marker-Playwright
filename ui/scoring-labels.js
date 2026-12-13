// Normalize explicit question numbering, retaining all meaningful suffix text.
export function scoringLabelKey(label) {
  const text = String(label ?? '').trim()
    .replace(/^[①-⑳]\s*(?=(?:第\s*)?[（(]\s*\d+\s*[）)]|第\s*\d+\s*问)/u, '')
    .normalize('NFKC').trim()
    .replace(/^\d+\s*(?=\(\s*\d+\s*\))/u, '')
    // Strip an outer list index only when an explicit inner question remains.
    .replace(/^\(\s*\d+\s*\)\s*(?=第\s*(?:\(\s*\d+\s*\)|\d+\s*问))/u, '');
  const question = text.match(/^(?:第\s*)?\(\s*(\d+)\s*\)\s*(?:问\s*)?(.*)$/u) || text.match(/^第\s*(\d+)\s*问\s*(.*)$/u);
  if (!question) return `literal:${text}`;
  const suffix = question[2].replace(/\s+/gu, '').replace(/^([AB])空箱质量$/u, '$1质量');
  // Models may describe the same numbered scoring point as either
  // "第(1)问-2" or "第（1）问第2项". The question/item number is the stable
  // identity; the remaining wording is only a display label.
  const item = suffix.match(/^[-–—:：](\d+)/u) || suffix.match(/^第\s*(\d+)\s*(?:项|小问|步)/u);
  return item ? `question:${question[1]}:item:${item[1]}` : `question:${question[1]}:${suffix}`;
}

export const MAX_SCORE_ALLOCATION_ITEMS = 100;
export const MAX_SCORE_LABEL_LENGTH = 120;

export function validateScoreAllocationItems(value, maximum, step) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SCORE_ALLOCATION_ITEMS) {
    throw Error(`结构化分值分配格式无效（最多${MAX_SCORE_ALLOCATION_ITEMS}项）`);
  }
  if (!value.length) return [];
  if (!Number.isFinite(maximum) || maximum <= 0) throw Error('请先填写有效的总分');
  if (!Number.isFinite(step) || step <= 0) throw Error('请填写有效的得分步长');
  const keys = new Set();
  const items = value.map((item, index) => {
    const label = typeof item?.label === 'string' ? item.label.trim() : '';
    if (!label || label.length > MAX_SCORE_LABEL_LENGTH || /[\r\n]/u.test(label)) {
      throw Error(`第${index + 1}项需填写单行名称（最多${MAX_SCORE_LABEL_LENGTH}字）`);
    }
    const key = scoringLabelKey(label);
    if (keys.has(key)) throw Error(`结构化分值分配包含重复项目：${label}`);
    keys.add(key);
    const { maxScore } = item;
    if (!Number.isFinite(maxScore) || maxScore <= 0) throw Error(`“${label}”的满分必须为正数`);
    const units = maxScore / step;
    if (Math.round(units) < 1 || Math.abs(units - Math.round(units)) >= 1e-8) {
      throw Error(`“${label}”的满分必须符合${step}分步长`);
    }
    return { label, maxScore };
  });
  const total = items.reduce((sum, item) => sum + item.maxScore, 0);
  if (Math.abs(total - maximum) > 1e-8) {
    throw Error(`结构化分值分配合计为${Number(total.toFixed(8))}分，设置总分为${maximum}分`);
  }
  if (items.map(item => `${item.label}：${item.maxScore}分`).join('\n').length > 6000) {
    throw Error('结构化分值分配最多6000字');
  }
  return items;
}

const itemKey = item => typeof item.id === 'string' && item.id ? `id:${item.id}` : scoringLabelKey(item.label);
export function questionKey(label) {
  return scoringLabelKey(label).match(/^question:(\d+):/u)?.[1] || '';
}

export function matchScoringItem(detail, schema, details) {
  if(detail.id!==undefined)return schema.find(item=>item.id===detail.id);
  const exact=schema.find(item=>scoringLabelKey(item.label)===scoringLabelKey(detail.label));
  if(exact)return exact;
  const number=questionKey(detail.label);
  const targets=schema.filter(item=>questionKey(item.label)===number);
  const sources=details.filter(item=>questionKey(item.label)===number);
  if(number && targets.length===1 && sources.length===1 &&
    [targets[0].label,detail.label].some(label=>scoringLabelKey(label)===`question:${number}:`))return targets[0];
}

// A collision within any model makes the key unsafe to align.
export function alignScoringItems(...lists) {
  const aliases=new Map();
  // A bare question label can match its description only when each source has one item for that question.
  for(const list of lists)for(const item of list) {
    const number=questionKey(item.label);
    if(!number || item.id || scoringLabelKey(item.label)!==`question:${number}:`)continue;
    const grouped=lists.map(source=>source.filter(entry=>questionKey(entry.label)===number));
    if(grouped.every(source=>source.length<=1) && grouped.flat().every(entry=>!entry.id))
      for(const entry of grouped.flat())aliases.set(itemKey(entry),`question:${number}:`);
  }
  const alignedKey=item=>aliases.get(itemKey(item)) || itemKey(item);
  const counts = lists.map(list => {
    const map = new Map();
    for (const item of list) {
      const key = alignedKey(item);
      map.set(key, (map.get(key) || 0) + 1);
    }
    return map;
  });
  const rows = new Map();
  lists.forEach((list, source) => list.forEach((item, index) => {
    const key = alignedKey(item);
    const ambiguous = counts.some(count => (count.get(key) || 0) > 1);
    const rowKey = ambiguous ? `${source}:${index}:${key}` : key;
    if (!rows.has(rowKey)) rows.set(rowKey, { label: item.label, items: Array(lists.length).fill(undefined), ambiguous });
    rows.get(rowKey).items[source] = item;
  }));
  return [...rows.values()];
}

export function sameScoringItems(first, second) {
  return first.length === second.length && alignScoringItems(first, second).every(row =>
    !row.ambiguous && row.items[0] && row.items[1] && row.items[0].score === row.items[1].score &&
    row.items[0].maxScore === row.items[1].maxScore);
}
