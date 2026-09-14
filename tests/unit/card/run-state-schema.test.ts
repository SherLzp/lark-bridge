import { describe, expect, it } from 'vitest';
import { initialState, reduce } from '../../../src/card/run-state';

describe('run state terminal event schema', () => {
  it('separates reasoning paragraphs but not streaming chunks', () => {
    let state = reduce(initialState, { type: 'thinking', blockId: 'a', delta: 'Read' });
    state = reduce(state, { type: 'thinking', blockId: 'a', delta: 'ing' });
    state = reduce(state, { type: 'thinking', blockId: 'b', delta: 'Checking' });
    state = reduce(state, { type: 'text', delta: 'Progress' });
    state = reduce(state, { type: 'thinking', delta: 'Legacy' });
    state = reduce(state, { type: 'thinking', delta: ' chunks' });
    expect(state.reasoning.content).toBe('Reading\n\nChecking\n\nLegacy chunks');
  });

  it('maps done termination reasons onto visible terminal states', () => {
    expect(reduce(initialState, { type: 'done', terminationReason: 'normal' }).terminal).toBe(
      'done',
    );
    expect(
      reduce(initialState, { type: 'done', terminationReason: 'interrupted' }).terminal,
    ).toBe('interrupted');
    expect(reduce(initialState, { type: 'done', terminationReason: 'timeout' }).terminal).toBe(
      'idle_timeout',
    );
  });

  it('maps error termination reasons onto visible terminal states', () => {
    expect(
      reduce(initialState, {
        type: 'error',
        message: 'failed',
        terminationReason: 'failed',
      }).terminal,
    ).toBe('error');
    expect(
      reduce(initialState, {
        type: 'error',
        message: 'stopped',
        terminationReason: 'interrupted',
      }).terminal,
    ).toBe('interrupted');
    expect(
      reduce(initialState, {
        type: 'error',
        message: 'timeout',
        terminationReason: 'timeout',
      }).terminal,
    ).toBe('idle_timeout');
  });
});
