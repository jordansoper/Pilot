// Keeps MainActivity alive across fold/unfold and window resizes instead of
// restarting it, so the app just re-lays out.
const { withAndroidManifest } = require('@expo/config-plugins');

module.exports = (config) =>
  withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0];
    const main = app?.activity?.find((a) => a.$['android:name'] === '.MainActivity');
    if (main) {
      const want = ['keyboard', 'keyboardHidden', 'orientation', 'screenSize', 'smallestScreenSize', 'screenLayout', 'density', 'uiMode'];
      const have = (main.$['android:configChanges'] || '').split('|').filter(Boolean);
      main.$['android:configChanges'] = [...new Set([...have, ...want])].join('|');
      main.$['android:resizeableActivity'] = 'true';
    }
    return cfg;
  });
