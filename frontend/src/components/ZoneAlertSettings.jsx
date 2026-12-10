import React, { useCallback, useEffect, useState } from 'react';
import { View, StyleSheet, TouchableOpacity, Switch, Alert, Platform } from 'react-native';
import * as Location from 'expo-location';
import { Text } from './Text';
import { colors, spacing, shapes } from '../theme/theme';
import { disableZoneAlerts, enableZoneAlerts, getZoneSettings, previewZoneAlert, setAnnounceGreen, zoneAlertsAllowed } from '../utils/zoneAlerts';

/** Settings section for zone notifications. */
export const ZoneAlertSettings = () => {
  const [settings, setSettings] = useState({ enabled: false, announceGreen: false });
  const [background, setBackground] = useState(false);
  const [busy, setBusy] = useState(false);
  const phone = Platform.OS !== 'web';

  const load = useCallback(async () => {
    setSettings(await getZoneSettings());
    if (phone) setBackground((await Location.getBackgroundPermissionsAsync().catch(() => ({}))).status === 'granted');
  }, [phone]);
  useEffect(() => { load(); }, [load]);

  const toggle = async (on) => {
    setBusy(true);
    try {
      if (!on) await disableZoneAlerts();
      else {
        const r = await enableZoneAlerts();
        if (r.reason) Alert.alert(r.enabled ? 'Zone alerts are on' : 'Zone alerts are off', r.reason);
      }
    } finally {
      setBusy(false);
      load();
    }
  };

  const preview = async () => {
    setBusy(true);
    try {
      const r = await previewZoneAlert();
      Alert.alert(r.shown ? r.message.title : 'No alert', r.shown ? r.message.body : r.reason);
    } catch (e) {
      Alert.alert('No alert', 'Your position is not available yet.');
    }
    setBusy(false);
  };

  const status = !phone ? 'Needs a phone.'
    : !zoneAlertsAllowed() ? 'Switched off for this app.'
    : !settings.enabled ? 'Tells you when you enter a Green, Yellow, Orange or Red zone. Uses your location in the background.'
    : background ? 'On, also with the screen locked. Works offline in areas saved on this phone.'
    : 'On only while the app is open. Set location to "Allow all the time" for locked-screen alerts.';
  const track = { false: colors.outline, true: colors.primary };

  return (
    <>
      <Text variant="labelSm" color={colors.primary} style={styles.sectionHeader}>ZONE ALERTS</Text>
      <View style={styles.card}>
        <View style={styles.row}>
          <View style={styles.text}>
            <Text variant="labelLg" style={styles.bold}>Zone notifications</Text>
            <Text variant="bodyMd" color={colors['on-surface-variant']}>{status}</Text>
          </View>
          <Switch value={settings.enabled} onValueChange={toggle} disabled={busy || !phone} trackColor={track} />
        </View>
        <View style={styles.divider} />
        <View style={styles.row}>
          <View style={styles.text}>
            <Text variant="labelLg" style={styles.bold}>Also alert for Green zones</Text>
            <Text variant="bodyMd" color={colors['on-surface-variant']}>Off: Green is announced only the first time.</Text>
          </View>
          <Switch value={settings.announceGreen} onValueChange={async (v) => setSettings(await setAnnounceGreen(v))} disabled={!settings.enabled} trackColor={track} />
        </View>
        <View style={styles.divider} />
        <TouchableOpacity style={styles.row} onPress={preview} disabled={busy || !phone}>
          <View style={styles.text}>
            <Text variant="labelLg" style={styles.bold}>Show the alert for where I am now</Text>
            <Text variant="bodyMd" color={colors['on-surface-variant']}>A preview. Nothing is sent to anyone.</Text>
          </View>
        </TouchableOpacity>
      </View>
    </>
  );
};

const styles = StyleSheet.create({
  sectionHeader: { textTransform: 'uppercase', letterSpacing: 1, marginBottom: spacing.sm, marginLeft: spacing.sm, fontWeight: 'bold' },
  card: { backgroundColor: colors.white, borderRadius: shapes.roundedLg, marginBottom: spacing.xl, borderWidth: 1, borderColor: colors['outline-variant'], overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', padding: spacing.md },
  text: { flex: 1, paddingRight: 8 },
  bold: { fontWeight: 'bold' },
  divider: { height: 1, backgroundColor: colors['outline-variant'], marginLeft: spacing.md },
});
