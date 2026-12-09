import { absent, programOf } from '../intake/contracts.js';
import { publicCaptionVersion } from './shields.js';

function samePosition(left, right) {
  return left.start === right.start && left.end === right.end;
}

export function compareVersions(state, program, id, left, right) {
  programOf(program);
  const record = state.captions[program].find(item => item.id === id);
  const original = record?.versions.find(item => item.rev === left);
  const edited = record?.versions.find(item => item.rev === right);
  if (!original || !edited) throw absent('caption-version', '指定的转录版本未收到');
  const impacts = state.cases.filter(item => item.program === program)
    .map(item => ({
      id: item.id,
      phase: item.phase,
      currentPin: item.evidence.find(marker => marker.id === id)?.rev ?? null,
      records: item.decisions.flatMap(decision =>
        decision.evidence.some(marker => marker.id === id) ? [decision.caseRev] : []),
    }))
    .filter(item => item.currentPin !== null || item.records.length > 0);
  return {
    original: publicCaptionVersion(state, program, original),
    edited: publicCaptionVersion(state, program, edited),
    positionChanged: !samePosition(original, edited),
    textChanged: original.text !== edited.text,
    impacts,
  };
}

function neighbor(sorted, position, distance) {
  const item = sorted[position + distance];
  if (!item) return null;
  return { id: item.id, rev: item.rev, start: item.start, end: item.end, text: item.text };
}

export function contextFor(state, program, id, rev) {
  programOf(program);
  const items = state.captions[program];
  const anchorEntry = items.find(item => item.id === id);
  const anchor = anchorEntry?.versions.find(entry => entry.rev === rev);
  if (!anchor) throw absent('caption-version', '找不到用于定位的转录版本');
  const neighbors = items.filter(item => item.id !== id).map(item => item.versions.at(-1))
    .concat(anchor).sort((left, right) =>
      left.start - right.start || left.end - right.end || left.id.localeCompare(right.id));
  const position = neighbors.findIndex(item => item.id === id);
  const precedingRaw = neighbor(neighbors, position, -1);
  const followingRaw = neighbor(neighbors, position, 1);
  return {
    anchor: publicCaptionVersion(state, program, anchor),
    preceding: precedingRaw ? publicCaptionVersion(state, program, precedingRaw) : null,
    following: followingRaw ? publicCaptionVersion(state, program, followingRaw) : null,
    overlapsEarlier: Boolean(precedingRaw && precedingRaw.end > anchor.start),
    overlapsLater: Boolean(followingRaw && anchor.end > followingRaw.start),
    contextSource: 'current',
  };
}
