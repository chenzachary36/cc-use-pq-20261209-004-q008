import { compareVersions, contextFor } from './receipt.js';
import { acceptCaptions, currentCaption, listing, readVersions } from '../intake/captions.js';
import { absent, batchOf, conflict, identify, invalid, outcomeOf, programOf, reviewerOf, revision, text, topicOf } from '../intake/contracts.js';
import { SHIELD_ID, nextShieldId, readLiftNote, readShieldTarget, shieldsFor } from './shields.js';

const copy = value => structuredClone(value);

function recordOf(state, id) {
  const found = state.cases.find(item => item.id === id);
  if (!found) throw absent('case', '没有找到该案卷');
  return found;
}

function staleMarkers(state, record) {
  return record.evidence.flatMap(marker => {
    const current = currentCaption(state, record.program, marker.id);
    return current.rev === marker.rev ? [] : [{ id: marker.id, pinned: marker.rev, current: current.rev }];
  });
}

function projection(state, record) {
  return { ...record, stale: staleMarkers(state, record), programInfo: programOf(record.program) };
}

function summary(state, record) {
  return {
    id: record.id, owner: record.owner, rev: record.rev, phase: record.phase,
    program: programOf(record.program), topic: topicOf(record.topic), priority: record.priority,
    opened: record.events[0].at, changed: record.events.at(-1).at,
    evidenceCount: record.evidence.length, staleCount: staleMarkers(state, record).length,
    lastOutcome: record.decisions.at(-1)?.outcome ?? null,
  };
}

function event(record, type, by, at, extra = {}) {
  record.rev++;
  record.events.push({ type, by, at, rev: record.rev, ...extra });
}

function relevantPhase(record, phase) {
  if (record.phase !== phase) throw conflict('phase', '案卷状态已变化', { phase: record.phase });
}

function chooseEvidence(state, record, choice) {
  if (!Array.isArray(choice) || choice.length > 25) throw invalid('evidence', '最多选择 25 条片段作为证据');
  const ids = new Set();
  return choice.map(marker => {
    const id = identify(marker?.id, '证据片段');
    if (ids.has(id)) throw invalid('evidence', '同一片段不可重复');
    ids.add(id);
    const rev = revision(marker.rev);
    const candidate = currentCaption(state, record.program, id);
    if (candidate.rev !== rev) {
      throw conflict('caption-moved', '片段已有新版，请核对后选择', { id, current: candidate.rev });
    }
    return copy(candidate);
  });
}

function readInput(action, data) {
  switch (action) {
    case 'open':
      if (!['routine', 'urgent'].includes(data.priority)) throw invalid('priority', '请选择复核优先级');
      return { program: programOf(data.program).id, topic: topicOf(data.topic).id, priority: data.priority,
        note: text(data.note, '登记说明', 400) };
    case 'annotate': return { base: revision(data.base), choice: data.choice };
    case 'claim': return { base: revision(data.base), note: text(data.note, '交接说明', 400) };
    case 'decide': return { base: revision(data.base), outcome: outcomeOf(data.outcome).id, note: text(data.note, '处置说明', 400) };
    case 'reopen': return { base: revision(data.base), note: text(data.note, '复核说明', 400) };
    default: throw invalid('action', '没有该办理方式');
  }
}

export class Board {
  constructor(archive, clock = () => new Date()) {
    this.archive = archive;
    this.clock = clock;
  }

  queue(filter = {}) {
    return this.archive.query(state => {
      const records = state.cases.filter(item =>
        (!filter.phase || item.phase === filter.phase) &&
        (!filter.program || item.program === filter.program) &&
        (!filter.owner || item.owner === filter.owner));
      records.sort((left, right) => Number(right.priority === 'urgent') - Number(left.priority === 'urgent') ||
        Number(left.id.slice(1)) - Number(right.id.slice(1)));
      return { seq: state.seq, items: records.map(item => summary(state, item)) };
    });
  }

  read(id) {
    return this.archive.query(state => projection(state, recordOf(state, id)));
  }

  captions(program, filter) {
    return this.archive.query(state => listing(state, program, filter));
  }

  versions(program, id) {
    return this.archive.query(state => readVersions(state, program, id));
  }

  compare(program, id, left, right) {
    return this.archive.query(state => compareVersions(state, program, id, left, right));
  }

  context(program, id, rev) {
    return this.archive.query(state => contextFor(state, program, id, rev));
  }

  allShields(program) {
    return this.archive.query(state => ({
      items: state.shields
        .filter(item => !program || item.program === program)
        .map(item => copy(item))
        .sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id)),
    }));
  }

  shields(program) {
    programOf(program);
    return this.archive.query(state => ({ items: shieldsFor(state, program).map(item => copy(item)) }));
  }

  createShield(actor, program, body) {
    reviewerOf(actor);
    programOf(program);
    const target = readShieldTarget(body ?? {});
    return this.archive.write(actor, body?.request, 'shield-create', { program, ...target }, state => {
      const at = this.clock().toISOString();
      let anchor = null;
      let start;
      let end;
      if (target.anchor) {
        const entry = state.captions[program].find(item => item.id === target.anchor.id);
        const version = entry?.versions.find(item => item.rev === target.anchor.rev);
        if (!version) throw absent('caption-version', '要隐去的转录版本未收到');
        anchor = copy(version);
        start = version.start;
        end = version.end;
      }
      if (target.range) {
        start = target.range.start;
        end = target.range.end;
      }
      const { id, seq } = nextShieldId(state);
      const shield = {
        id, program, status: 'active', start, end,
        caption: target.anchor ? { id: target.anchor.id, rev: target.anchor.rev } : null,
        anchor,
        note: target.note, actor, at,
        events: [{ type: 'create', by: actor, at, note: target.note }],
        lift: null,
      };
      state.shields.push(shield);
      state.nextShield = seq + 1;
      return { shield: copy(shield) };
    });
  }

  liftShield(actor, program, id, body) {
    reviewerOf(actor);
    programOf(program);
    const note = readLiftNote(body ?? {});
    if (typeof id !== 'string' || !SHIELD_ID.test(id)) throw invalid('shield-id', '屏蔽范围编号无效');
    const shieldId = id;
    return this.archive.write(actor, body?.request, 'shield-lift', { program, shieldId, note }, state => {
      const shield = state.shields.find(item => item.id === shieldId && item.program === program);
      if (!shield) throw absent('shield', '没有找到该屏蔽范围');
      if (shield.status !== 'active') throw conflict('shield-lifted', '该屏蔽范围已经解除');
      const at = this.clock().toISOString();
      shield.status = 'lifted';
      shield.lift = { by: actor, at, note };
      shield.events.push({ type: 'lift', by: actor, at, note });
      return { shield: copy(shield) };
    });
  }

  ingest(program, body) {
    programOf(program);
    batchOf(body.items);
    return this.archive.write('intake', body.request, program, body.items,
      state => acceptCaptions(state, program, body.items));
  }

  submit(actor, action, id, body) {
    reviewerOf(actor);
    const fields = readInput(action, body);
    return this.archive.write(actor, body.request, action, { id, ...fields }, state => {
      const at = this.clock().toISOString();
      if (action === 'open') {
        const record = {
          id: 'R' + state.nextCase++, owner: actor, phase: 'open', rev: 0, evidence: [],
          decisions: [], events: [], ...fields,
        };
        event(record, 'open', actor, at, { note: fields.note });
        state.cases.push(record);
        return { record: projection(state, record) };
      }

      const record = recordOf(state, id);
      if (record.rev !== fields.base) {
        throw conflict('stale-case', '案卷已更新，请重新读取', { expected: fields.base, actual: record.rev });
      }
      relevantPhase(record, action === 'reopen' ? 'closed' : 'open');
      if (action !== 'claim' && actor !== record.owner) {
        throw conflict('owner', '当前案卷由另一名审核员办理', { owner: record.owner });
      }
      switch (action) {
        case 'claim': {
          if (actor === record.owner) throw conflict('already-owned', '此案卷已经由你办理');
          const from = record.owner;
          record.owner = actor;
          event(record, 'claim', actor, at, { from, note: fields.note });
          break;
        }
        case 'annotate':
          record.evidence = chooseEvidence(state, record, fields.choice);
          event(record, 'annotate', actor, at, { ids: record.evidence.map(item => ({ id: item.id, rev: item.rev })) });
          break;
        case 'decide': {
          if (fields.outcome !== 'clear' && !record.evidence.length) {
            throw conflict('missing-evidence', '此处置须先确认至少一个证据片段');
          }
          const stale = staleMarkers(state, record);
          if (stale.length) throw conflict('stale-evidence', '证据内容有新版，请核对后结案', stale);
          record.phase = 'closed';
          event(record, 'decide', actor, at, { outcome: fields.outcome });
          record.decisions.push({
            caseRev: record.rev, by: actor, at, reason: fields.note, outcome: fields.outcome,
            evidence: copy(record.evidence),
          });
          break;
        }
        case 'reopen':
          record.phase = 'open';
          event(record, 'reopen', actor, at, { note: fields.note });
          break;
      }
      return { record: projection(state, record) };
    });
  }

  export(id, rev) {
    return this.archive.query(state => {
      const record = recordOf(state, id);
      const decision = rev === undefined ? record.decisions.at(-1)
        : record.decisions.find(item => item.caseRev === rev);
      if (!decision) throw absent('decision', '没有找到该正式处置凭证');
      return { schema: 1, id, program: programOf(record.program), topic: topicOf(record.topic), decision };
    });
  }
}
