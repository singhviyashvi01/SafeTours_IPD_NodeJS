import React, { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Switch, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Text } from './Text';
import { colors, spacing, shapes } from '../theme/theme';
import { relayService, relaySupported } from '../services/relayService';
import { relaySummary, relayWarnings, ownAlertView } from '../offline/relayView';

/** The native status, re-read every few seconds while a screen shows it. */
function useRelayStatus() {
  const [status, setStatus] = useState(null);
  const read = useCallback(() => relayService.status().then(setStatus), []);
  useEffect(() => {
    if (!relaySupported) return undefined;
    read();
    const timer = setInterval(read, 3000);
    return () => clearInterval(timer);
  }, [read]);
  return [status, read];
}

/** SOS screen: how far the user's own SOS got by Bluetooth. Renders nothing when it is not on the relay. */
export const RelayAlertCard = ({ alertId }) => {
  const [status] = useRelayStatus();
  const view = alertId ? ownAlertView(status, alertId) : null;
  if (!view) return null;
  return (
    <View style={[styles.card, styles.pad]}>
      <Text variant="labelLg" style={styles.bold}>{view.title}</Text>
      {view.lines.map((line) => (
        <View key={line.text} style={styles.line}>
          <Ionicons name={line.done ? 'checkmark-circle' : 'ellipse-outline'} size={18} color={line.done ? colors.primary : colors.outline} />
          <Text variant="bodyMd" style={styles.flex}>{line.text}</Text>
        </View>
      ))}
    </View>
  );
};

/** Safety setup: the switch, with the user's consent to what a relay phone does. */
export const RelaySetupCard = () => {
  const [status, read] = useRelayStatus();
  const [busy, setBusy] = useState(false);

  const switchOn = async () => {
    setBusy(true);
    const result = await relayService.enable();
    setBusy(false);
    if (!result.ok) Alert.alert('Relay not started', result.message);
    read();
  };

  const toggle = (on) => {
    if (!on) return relayService.disable().then(read);
    return Alert.alert(
      'Switch on the Bluetooth relay?',
      'Your SOS can travel through nearby SafeTours phones, and your phone will pass on theirs, even when locked.\n\n'
        + 'Your phone may send an emergency SMS from your SIM for a stranger (charges may apply). '
        + 'A relayed SOS carries the sender\'s name, phone number and location, never their contacts.',
      [{ text: 'Cancel', style: 'cancel' }, { text: 'Switch on', onPress: switchOn }]
    );
  };

  return (
    <View style={styles.card}>
      <View style={styles.row}>
        <View style={styles.flex}>
          <Text variant="labelLg" style={styles.bold}>Pass SOS alerts by Bluetooth</Text>
          <Text variant="bodyMd" color={colors['on-surface-variant']}>{busy ? 'Starting…' : relaySummary(status)}</Text>
          {relayWarnings(status).map((w) => (
            <Text key={w} variant="bodyMd" color={colors.error}>{w}</Text>
          ))}
        </View>
        <Switch value={Boolean(status && status.enabled)} onValueChange={toggle} disabled={!relaySupported || busy} trackColor={{ false: colors.outline, true: colors.primary }} />
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  card: { backgroundColor: colors.white, borderRadius: shapes.roundedLg, marginBottom: spacing.xl, borderWidth: 1, borderColor: colors['outline-variant'], overflow: 'hidden' },
  pad: { padding: spacing.md, gap: 8 },
  row: { flexDirection: 'row', alignItems: 'center', padding: spacing.md, gap: 10 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  flex: { flex: 1 },
  bold: { fontWeight: 'bold' },
});
