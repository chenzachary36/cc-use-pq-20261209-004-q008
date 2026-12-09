import { outcomes, programs, staff, topics } from '../intake/contracts.js';
import { SHIELD_ID } from './shields.js';

const insist = (condition, label) => {
  if (!condition) throw Error('归档校验失败：' + label);
};
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const idOf = (rows, id) => rows.some(row => row.id === id);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function verifyCaptions(state) {
  const index = new Map();
  for (const program of programs) {
    const items = state.captions?.[program.id];
    insist(Array.isArray(items), '缺少节目转录');
    for (const item of items) {
      const key = program.id + '/' + item.id;
      insist(typeof item.id === 'string' && !index.has(key), '片段标识重复');
      insist(Array.isArray(item.versions) && item.versions.length, '缺少转录版本');
      let previous = 0;
      for (const entry of item.versions) {
        insist(entry.id === item.id && Number.isInteger(entry.rev) && entry.rev > previous, '转录版本乱序');
        insist(Number.isInteger(entry.start) && Number.isInteger(entry.end) && entry.start >= 0 && entry.start < entry.end &&
          typeof entry.text === 'string' && entry.text.length > 0, '片段边界或内容非法');
        previous = entry.rev;
      }
      index.set(key, item.versions);
    }
  }
  return index;
}

function verifyEvidence(index, record, evidence, label) {
  insist(Array.isArray(evidence), label);
  const seen = new Set();
  for (const marker of evidence) {
    const versions = index.get(record.program + '/' + marker.id) ?? [];
    insist(!seen.has(marker.id) && versions.some(item => same(item, marker)), label);
    seen.add(marker.id);
  }
}

function verifyCase(record, index, nextCase) {
  insist(/^R[1-9]\d*$/.test(record.id) && Number(record.id.slice(1)) < nextCase &&
    idOf(programs, record.program) && idOf(topics, record.topic) && idOf(staff, record.owner), '案卷身份不完整');
  insist(Number.isInteger(record.rev) && record.rev > 0 && Array.isArray(record.events) &&
    record.events.length === record.rev && record.events[0].type === 'open' &&
    Array.isArray(record.decisions), '案卷版本不连贯');
  verifyEvidence(index, record, record.evidence, '当前证据无法找回');
  let phase = 'open';
  let decisionIndex = 0;
  for (const [i, event] of record.events.entries()) {
    insist(event.rev === i + 1 && idOf(staff, event.by) && time(event.at), '办理历史版本或时间非法');
    switch (event.type) {
      case 'open':
        insist(i === 0, '重复登记');
        break;
      case 'claim':
      case 'annotate':
        insist(phase === 'open', '已结案案卷被直接改写');
        break;
      case 'decide': {
        const decision = record.decisions[decisionIndex++];
        insist(phase === 'open' && decision?.caseRev === event.rev && time(decision.at) &&
          idOf(outcomes, decision.outcome) && decision.by === event.by &&
          typeof decision.reason === 'string', '历史结论与办理事件不符');
        verifyEvidence(index, record, decision.evidence, '历史结论证据被改写');
        phase = 'closed';
        break;
      }
      case 'reopen':
        insist(phase === 'closed', '重复打开案卷');
        phase = 'open';
        break;
      default:
        insist(false, '未知办理事件');
    }
  }
  insist(record.phase === phase && decisionIndex === record.decisions.length, '办理状态与历史不符');
}

function verifyShields(state, index) {
  insist(Array.isArray(state.shields), '缺少屏蔽范围记录');
  insist(Number.isInteger(state.nextShield) && state.nextShield > 0, '屏蔽编号计数非法');
  const seen = new Set();
  for (const shield of state.shields) {
    insist(SHIELD_ID.test(shield.id) && Number(shield.id.slice(1)) < state.nextShield, '屏蔽范围身份不完整');
    insist(!seen.has(shield.id), '屏蔽范围编号重复');
    seen.add(shield.id);
    insist(idOf(programs, shield.program), '屏蔽范围节目非法');
    insist(Number.isInteger(shield.start) && Number.isInteger(shield.end) &&
      shield.start >= 0 && shield.start < shield.end && shield.end <= 86400000, '屏蔽范围边界非法');
    insist(idOf(staff, shield.actor) && time(shield.at), '屏蔽操作人或时间非法');
    insist(['active', 'lifted'].includes(shield.status), '屏蔽状态非法');
    insist(typeof shield.note === 'string', '屏蔽说明非法');
    insist(Array.isArray(shield.events) && shield.events.length >= 1, '屏蔽办理事件缺失');
    for (const event of shield.events) {
      insist(idOf(staff, event.by) && time(event.at) &&
        (event.type === 'create' || event.type === 'lift'), '屏蔽事件非法');
    }
    insist(shield.events[0].type === 'create' && shield.actor === shield.events[0].by &&
      shield.at === shield.events[0].at, '屏蔽登记事件不一致');
    if (shield.anchor) {
      const versions = index.get(shield.program + '/' + shield.anchor.id) ?? [];
      insist(versions.some(item => same(item, shield.anchor)), '屏蔽锚点证据被改写');
      insist(shield.anchor.id === shield.caption?.id && shield.anchor.rev === shield.caption?.rev,
        '屏蔽锚点标识不一致');
    } else {
      insist(shield.caption === null || shield.caption === undefined, '纯范围屏蔽不应带片段锚点');
    }
    if (shield.status === 'lifted') {
      insist(shield.lift && idOf(staff, shield.lift.by) && time(shield.lift.at), '解除记录非法');
      const last = shield.events.at(-1);
      insist(last.type === 'lift' && last.by === shield.lift.by && last.at === shield.lift.at,
        '解除事件与记录不符');
    } else {
      insist(shield.lift === null || shield.lift === undefined, '进行中的屏蔽不应有解除记录');
      insist(shield.events.length === 1, '进行中的屏蔽不应有后续事件');
    }
  }
}

export function auditArchive(state) {
  insist(state?.schema === 1 && Number.isInteger(state.seq) && state.seq >= 0 &&
    Number.isInteger(state.nextCase) && state.nextCase > 0 && Array.isArray(state.cases) &&
    Array.isArray(state.shields) &&
    state.operations && Object.getPrototypeOf(state.operations) === Object.prototype, '格式未知');
  const index = verifyCaptions(state);
  verifyShields(state, index);
  const seen = new Set();
  for (const record of state.cases) {
    insist(!seen.has(record.id), '案卷编号重复');
    verifyCase(record, index, state.nextCase);
    seen.add(record.id);
  }
  const sequences = new Set();
  for (const receipt of Object.values(state.operations)) {
    insist(typeof receipt.version === 'string' && Number.isInteger(receipt.seq) &&
      receipt.seq >= 1 && receipt.seq <= state.seq && !sequences.has(receipt.seq) && receipt.result, '操作凭证非法');
    sequences.add(receipt.seq);
  }
  insist(sequences.size === state.seq, '操作凭证不完整');
}
