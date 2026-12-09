import { identify, invalid, programOf, revision, text, windowOf } from '../intake/contracts.js';

export const SHIELD_ID = /^S[1-9]\d*$/;

export function intersectsScope(left, right) {
  return Number.isInteger(left.start) && Number.isInteger(left.end) &&
    Number.isInteger(right.start) && Number.isInteger(right.end) &&
    left.start < right.end && right.start < left.end;
}

export function shieldsFor(state, program) {
  programOf(program);
  return state.shields.filter(item => item.program === program);
}

export function activeShields(state, program) {
  return shieldsFor(state, program).filter(item => item.status === 'active');
}

export function blockingShield(state, program, version) {
  return activeShields(state, program).find(scope => intersectsScope(scope, version)) ?? null;
}

export function shieldSummary(shield) {
  return {
    id: shield.id,
    status: shield.status,
    start: shield.start,
    end: shield.end,
    captionId: shield.anchor?.id ?? shield.caption?.id ?? null,
    captionRev: shield.anchor?.rev ?? shield.caption?.rev ?? null,
  };
}

export function redactedMarker(version, shield) {
  return {
    id: version.id,
    rev: version.rev,
    start: version.start,
    end: version.end,
    redacted: true,
    withheld: { id: shield.id },
  };
}

// 来访者入口的统一投影：与任一有效屏蔽范围相交的版本只返回占位标记，不返回正文。
export function publicCaptionVersion(state, program, version) {
  const shield = blockingShield(state, program, version);
  return shield ? redactedMarker(version, shield) : { ...version };
}

export function readShieldTarget(body) {
  const note = body?.note === undefined || body.note === null ? '' : text(body.note, '隐去说明', 400);
  let anchor = null;
  if (body?.id !== undefined || body?.rev !== undefined) {
    anchor = { id: identify(body.id, '片段编号'), rev: revision(body.rev) };
  }
  let range = null;
  if (body?.start !== undefined || body?.end !== undefined) {
    range = windowOf(body);
  }
  if (!anchor && !range) throw invalid('shield-target', '请选择要隐去的片段或屏蔽时间范围');
  return { note, anchor, range };
}

export function readLiftNote(body) {
  const raw = body?.note;
  if (typeof raw === 'string' && raw.trim()) return text(raw, '解除说明', 400);
  return '审核员解除屏蔽范围';
}

export function nextShieldId(state) {
  const seq = Number.isInteger(state.nextShield) ? state.nextShield : state.shields.length + 1;
  return { id: 'S' + seq, seq };
}
