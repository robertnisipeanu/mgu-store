'use strict';

/* The drawn screens' native host states and their focus proxies. */
const PROXIES = [49, 24, 12];
const REPOSITORY_SELECTOR = 8;           // side menu, header slot and category tabs
const REPOSITORY_HOST = 'repositories';
const REPOSITORY_CHOICES = 46;
// Selector, All repositories and each source, then the side menu, header buttons and categories.
const REPOSITORY_PROXIES = REPOSITORY_CHOICES + 11;
const HOST_NAMES = { layer: 'Layer', embed: 'Embed' };

const suffix = (host) => host === REPOSITORY_HOST ? 'Repositories' : host;
const hostName = (mode, host) => `ST_OnlineApps_Store${HOST_NAMES[mode]}${suffix(host)}`;
const proxyName = (mode, host, i) => `store${HOST_NAMES[mode]}${suffix(host)}P${i}`;
const proxyCount = (host) => host === REPOSITORY_HOST ? REPOSITORY_PROXIES : PROXIES[host - 1];

const validId = (id) => typeof id === 'string' && id !== '';
/* The configured sources a repository choice may name: non-USB, valid ids, once each. */
function repositorySources(sources) {
    const seen = new Set();
    return (Array.isArray(sources) ? sources : []).filter((source) => {
        if (!source || source.usb || !validId(source.id) || seen.has(source.id)) {
            return false;
        }
        seen.add(source.id);
        return true;
    });
}
const repositoryIds = (sources) => repositorySources(sources).map((source) => source.id);

module.exports = { PROXIES, REPOSITORY_SELECTOR, REPOSITORY_HOST, REPOSITORY_CHOICES, REPOSITORY_PROXIES,
    HOST_NAMES, hostName, proxyName, proxyCount, repositorySources, repositoryIds };
