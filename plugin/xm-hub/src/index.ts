/*
 * @agents-io/plugin-xm-hub: the daemon's sessions as a provider of an xm hub, as a feature module
 * the daemon loads from its config file and from nowhere else:
 *
 *   "modules": [{ "use": "module", "module": "<this package>", "config": { "url": …, "token": "env:…", "scopes": […] } }]
 *
 * `manifest` (also the default export) is what a `modules` entry imports.
 */
import { xmHubModule } from './xm-hub.js';

export { xmHubModule, xmHubModule as manifest, resolveHubUrl, resolveXmHub, hubBy, xmHubTiming, XmError, type HubBy, type XmHubConfig, type XmHubSettings } from './xm-hub.js';
export { toXmEvent, type XmProjectionOptions, type XmSessionEvent } from './projection.js';
export type { HubPeer } from './peer.js';
export default xmHubModule;
