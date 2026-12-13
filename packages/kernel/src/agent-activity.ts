import type { AgentReachEntry, SessionInfo } from '@agents-io/protocol';

type Activity = NonNullable<AgentReachEntry['activity']>;

/** Reuse the already-resolved listing. Directory lookups must not hit a harness or read a second log. */
export function ownerAgentActivity(s: SessionInfo): Activity {
  const { placement: place, caps, tasks, runningChildren, queued } = s;
  const pane = place?.pane;
  const away = place?.state === 'away' || caps?.available === 'away';
  const ended = s.state === 'ended' || s.endedAt !== undefined;
  const steerPath = away ? 'away'
    : ended || caps?.readOnly || caps?.input === 'none' ? 'read_only'
    : caps?.input === 'limited' && caps.typeAhead !== undefined ? (caps.typeAhead ? 'terminal' : 'queue')
    : caps?.steer === 'none' ? 'queue' : caps?.steer;
  return {
    queued,
    ...(place?.hosting ? { hosting: place.hosting } : {}),
    ...(pane ? { pane: { mux: pane.mux, ...(pane.server ? { server: pane.server } : {}), id: pane.id } } : {}),
    ...(steerPath ? { steerPath } : {}),
    ...(!away && !ended && caps?.interrupt !== undefined ? { interrupt: caps.interrupt } : {}),
    ...(!away && place?.running !== undefined ? { running: place.running } : {}),
    ...(!away && !ended && tasks ? { tasks } : {}),
    ...(!away && !ended && !tasks && runningChildren ? { runningChildren } : {}),
  };
}
