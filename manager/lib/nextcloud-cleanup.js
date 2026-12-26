import { docker } from './dockerctl.js';
import { readEnvFile } from './store.js';

/**
 * K Nextcloud is gone from the panel (it stored the photo, video and voice messages K sent as
 * links, and the contacts and portfolio backups). A panel that had it can leave its containers
 * and images behind, which nothing else would remove. Those go at boot; its data does not.
 *
 * The two volumes stay, with the database passwords in .env that they were created with, so
 * nothing anyone uploaded is lost by an update: the log says how to delete them. The full
 * uninstallers (uninstall.sh, uninstall.ps1, the panel's teardown) still remove everything.
 */
export const NEXTCLOUD_CONTAINERS = ['kaspa-node-nextcloud', 'kaspa-node-nextcloud-db', 'kaspa-node-nextcloud-redis', 'kaspa-node-nextcloud-imaginary'];
export const NEXTCLOUD_VOLUMES = ['kaspa-node-nextcloud-data', 'kaspa-node-nextcloud-db-data'];
const BUILT_IMAGE = 'kaspa-one-click/nextcloud';

/**
 * The official images it was built on, by name: nextcloud:stable and each nextcloud:<major> an
 * update stepped through (kept in .env as NEXTCLOUD_STEP_TAGS and NEXTCLOUD_TAG). Not every
 * nextcloud image on the machine: another project may use one (audit S4).
 */
export function nextcloudBaseImages(env = readEnvFile()) {
    const tags = String(env.NEXTCLOUD_STEP_TAGS ?? '').split(',').map((t) => t.trim());
    tags.push(String(env.NEXTCLOUD_TAG ?? '').trim());
    const steps = [...new Set(tags.filter((t) => /^\d{1,3}$/.test(t)))];
    return ['nextcloud:stable', ...steps.map((t) => `nextcloud:${t}`), 'nextcloud/aio-imaginary:latest'];
}

export async function removeNextcloudLeftovers(log = () => {}) {
    const quiet = (args, timeoutMs = 60_000) => docker(args, { timeoutMs }).then(() => true, () => false);
    const exists = (args) => quiet(args, 15_000);

    let containers = 0;
    for (const name of NEXTCLOUD_CONTAINERS) {
        if ((await exists(['container', 'inspect', name])) && (await quiet(['rm', '-f', name], 120_000))) containers++;
    }

    // By ID, so untagged builds go too. A base image another container still uses stays (rm fails).
    const built = await docker(['image', 'ls', '--format', '{{.ID}}', BUILT_IMAGE], { timeoutMs: 30_000 })
        .then(({ stdout }) => [...new Set(stdout.split('\n').map((s) => s.trim()).filter(Boolean))])
        .catch(() => []);
    let images = 0;
    for (const id of built) if (await quiet(['image', 'rm', '-f', id])) images++;
    for (const image of nextcloudBaseImages()) {
        if ((await exists(['image', 'inspect', image])) && (await quiet(['image', 'rm', image]))) images++;
    }

    const kept = [];
    for (const volume of NEXTCLOUD_VOLUMES) if (await exists(['volume', 'inspect', volume])) kept.push(volume);

    if (containers || images) {
        log(
            `nextcloud: K Nextcloud is no longer part of the panel, so its ${containers} container${containers === 1 ? '' : 's'} ` +
                `and ${images} image${images === 1 ? '' : 's'} were removed.`,
        );
    }
    if (kept.length && (containers || images)) {
        log(`nextcloud: its data was kept in ${kept.join(' and ')}. Once nothing in it is needed: docker volume rm ${kept.join(' ')}`);
    }
    return { containers, images, kept };
}
