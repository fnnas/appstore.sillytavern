export const dataMarkers = ['_storage', 'default-user'];

export const migrationDirectories = [
    { key: 'data', label: 'Data', paths: ['', 'data'], target: '' },
    { key: 'extensions', label: 'Global extensions', paths: ['public/scripts/extensions/third-party', 'extensions'], target: '_global_extensions' },
    { key: 'plugins', label: 'Server plugins', paths: ['plugins'], target: '_server_plugins' },
];
