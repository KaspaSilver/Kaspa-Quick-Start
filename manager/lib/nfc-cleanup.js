import { docker } from './dockerctl.js';

/**
 * The NFC Card tab is gone (it loaded the KaChat-NFC applet onto a Java Card through a
 * `kachat-nfc` helper container). A panel that had it could leave three things behind,
 * which nothing else would ever remove: the helper container, the network made for it
 * alone (with this panel joined to it), and one image per KaChat-NFC release it built.
 * Removed at boot. Each step is quiet when there is nothing to remove. No card is changed.
 */
const CONTAINER = 'kaspa-node-kachat-nfc';
const NETWORK = 'kaspa-node-nfc';
const IMAGE_NAME = 'kaspa-quick-start/kachat-nfc';
const PANEL_CONTAINER = 'kaspa-node-manager';

export async function removeNfcLeftovers(log = () => {}) {
    const removed = [];
    const quiet = (args, timeoutMs = 30_000) => docker(args, { timeoutMs }).then(() => true, () => false);

    if ((await quiet(['inspect', '--format', '{{.Id}}', CONTAINER], 15_000)) && (await quiet(['rm', '-f', CONTAINER]))) {
        removed.push('its container');
    }

    if (await quiet(['network', 'inspect', NETWORK], 15_000)) {
        await quiet(['network', 'disconnect', '-f', NETWORK, PANEL_CONTAINER]);
        if (await quiet(['network', 'rm', NETWORK])) removed.push('its network');
    }

    // By ID, so untagged ones go too; one ID can carry several release tags.
    const images = await docker(['image', 'ls', '--format', '{{.ID}}', IMAGE_NAME], { timeoutMs: 30_000 })
        .then(({ stdout }) => [...new Set(stdout.split('\n').map((s) => s.trim()).filter(Boolean))])
        .catch(() => []);
    let gone = 0;
    for (const image of images) if (await quiet(['image', 'rm', '-f', image], 60_000)) gone++;
    if (gone) removed.push(`${gone} image${gone === 1 ? '' : 's'}`);

    if (removed.length) log(`nfc: the NFC Card tab is gone, so its helper's leftovers were removed: ${removed.join(', ')}`);
    return removed;
}
