// Stored media paths are relative to the user data directory. Apply the
// gateway prefix only when requesting them, not when saving or deleting them.
export function appMediaUrl(value) {
    if (typeof value !== 'string'
        || !/^\/(?:user|assets|characters|backgrounds|img|User(?:%20| )Avatars)\//.test(value)) {
        return value;
    }
    const base = new URL(document.baseURI);
    const target = new URL(value.slice(1), base);
    return target.origin === base.origin && target.pathname.startsWith(base.pathname)
        ? base.pathname + value.slice(1)
        : '';
}
