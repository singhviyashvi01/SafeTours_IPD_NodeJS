import React, { useCallback, useEffect, useState } from 'react';
import { Alert, AppState, Linking, Platform, ScrollView, StyleSheet, Switch, TextInput, TouchableOpacity, View } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import * as Location from 'expo-location';
import * as Notifications from 'expo-notifications';
import { Screen } from '../../components/Screen';
import { Text } from '../../components/Text';
import { colors, spacing, shapes } from '../../theme/theme';
import { contactsCache } from '../../services/contactsCache';
import { safetyPin } from '../../services/safetyPin';
import { smsPermissionStatus, directSmsSupported } from '../../services/smsSender';
import { setupNotificationChannels } from '../../services/pushNotifications';
import { explainAndRequestSmsPermission } from '../../utils/smsPermissionFlow';
import { DEFAULT_SETTINGS, getGuardSettings, saveGuardSettings, ladderAllowed } from '../../utils/safetyGuard';
import { RUNGS } from '../../offline/ladderCore';
import { RelaySetupCard } from '../../components/RelayCards';

/**
 * Safety setup: everything that has to be in place for SafeTours to alert somebody when the user cannot, with the
 * real state of each item, plus stop checks, the PINs and the (opt-in) emergency number.
 */
const status = async (fn) => {
  try {
    return (await fn()).status;
  } catch (e) {
    return 'unknown';
  }
};

export const SafetySetupScreen = () => {
  const navigation = useNavigation();
  const [items, setItems] = useState(null);
  const [settings, setSettings] = useState(DEFAULT_SETTINGS);
  const [hasPin, setHasPin] = useState(false);
  const [safe, setSafe] = useState('');
  const [duress, setDuress] = useState('');
  const [number, setNumber] = useState('');

  const load = useCallback(async () => {
    const contacts = await contactsCache.get();
    setItems({
      location: await status(Location.getForegroundPermissionsAsync),
      background: await status(Location.getBackgroundPermissionsAsync),
      notifications: await status(Notifications.getPermissionsAsync),
      sms: await smsPermissionStatus(),
      contacts: contacts ? contacts.contacts.filter((c) => c.phone).length : 0,
    });
    const s = await getGuardSettings();
    setSettings(s);
    setNumber(s.emergencyNumber);
    setHasPin(await safetyPin.isSet());
  }, []);

  useEffect(() => {
    load();
    const sub = AppState.addEventListener('change', (s) => s === 'active' && load()); // back from Android settings
    return () => sub.remove();
  }, [load]);

  const save = async (patch) => setSettings(await saveGuardSettings(patch));

  const allow = async (request) => {
    const r = await request().catch(() => ({ status: 'denied', canAskAgain: false }));
    if (r.status !== 'granted' && r.canAskAgain === false) Linking.openSettings();
    load();
  };

  const savePins = async () => {
    const r = await safetyPin.set(safe, duress);
    if (!r.ok) return Alert.alert('PINs not saved', r.problem);
    setSafe('');
    setDuress('');
    setHasPin(true);
    return Alert.alert('PINs saved', 'From now on "I\'m safe" asks for a PIN. The second PIN looks the same and silently alerts your contacts.');
  };

  const removePins = () => Alert.alert('Remove PINs?', '"I\'m safe" will no longer ask for a PIN, and there is no duress code.', [
    { text: 'Keep', style: 'cancel' },
    { text: 'Remove', style: 'destructive', onPress: async () => { await safetyPin.clear(); load(); } },
  ]);

  const setEmergency = (on) => {
    const typed = number.replace(/[^\d+]/g, '');
    if (!on) return save({ emergencyTextEnabled: false });
    if (typed.length < 3) return Alert.alert('Type a number first', 'While testing, use a phone of your own team, not an emergency number.');
    return Alert.alert(
      `Text ${typed} automatically?`,
      `When you do not answer a safety prompt, SafeTours will text ${typed} your location as well as your contacts. A false alarm reaches whoever owns that number. While testing, use a team phone.`,
      [{ text: 'Cancel', style: 'cancel' }, { text: 'Switch on', onPress: () => save({ emergencyTextEnabled: true, emergencyNumber: typed }) }]
    );
  };

  const granted = (v) => v === 'granted';
  const checks = items ? [
    { title: 'Location', ok: granted(items.location), text: 'Needed to say where you are.', fix: () => allow(Location.requestForegroundPermissionsAsync) },
    { title: 'Location all the time', ok: granted(items.background), text: 'Needed to check on you with the screen locked.', fix: () => allow(Location.requestBackgroundPermissionsAsync) },
    { title: 'Notifications', ok: granted(items.notifications), text: 'Needed to show the prompts.', fix: () => allow(async () => { await setupNotificationChannels(); return Notifications.requestPermissionsAsync(); }) },
    ...(Platform.OS === 'android' ? [{
      title: 'Send SMS', ok: directSmsSupported && granted(items.sms),
      text: directSmsSupported ? 'Needed to text your contacts when you cannot press anything.' : 'This build cannot send texts by itself (Expo Go). Use the development build.',
      fix: directSmsSupported ? async () => { await explainAndRequestSmsPermission(); load(); } : null,
    }] : [{ title: 'Send SMS', ok: false, text: 'iPhones cannot send a text without you tapping Send, so nothing is texted if you cannot answer.', fix: null }]),
    { title: 'Emergency contacts', ok: items.contacts > 0, text: items.contacts ? `${items.contacts} saved on this phone.` : 'Add at least one, or nobody can be alerted.', fix: () => navigation.navigate('EmergencyContacts') },
    { title: 'Battery restriction', ok: null, text: 'Cannot be checked by the app. Set SafeTours to "Unrestricted", or the phone may stop it in the background.', fix: () => Linking.openSettings() },
  ] : [];

  const track = { false: colors.outline, true: colors.primary };
  const minutes = ['GREEN', 'YELLOW', 'ORANGE', 'RED'].map((l) => `${l[0]}${l.slice(1).toLowerCase()} ${RUNGS[l].stopMinutes}`).join(', ');

  return (
    <Screen>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} accessibilityLabel="Back" style={{ marginRight: spacing.sm }}>
          <Ionicons name="arrow-back" size={26} color={colors.primary} />
        </TouchableOpacity>
        <Text variant="headlineMd" style={styles.bold}>Safety setup</Text>
      </View>
      <ScrollView contentContainerStyle={{ padding: spacing.md }} keyboardShouldPersistTaps="handled">
        <Text variant="labelSm" color={colors.primary} style={styles.section}>WHAT MUST BE ALLOWED</Text>
        <View style={styles.card}>
          {checks.map((c) => (
            <TouchableOpacity key={c.title} style={styles.row} onPress={c.fix} disabled={!c.fix}>
              <Ionicons name={c.ok ? 'checkmark-circle' : c.ok === null ? 'help-circle' : 'alert-circle'} size={22} color={c.ok ? colors.primary : c.ok === null ? colors.outline : colors.error} />
              <View style={styles.text}>
                <Text variant="labelLg" style={styles.bold}>{c.title}</Text>
                <Text variant="bodyMd" color={colors['on-surface-variant']}>{c.text}</Text>
              </View>
              {c.fix && !c.ok ? <Ionicons name="chevron-forward" size={20} color={colors.outline} /> : null}
            </TouchableOpacity>
          ))}
        </View>

        <Text variant="labelSm" color={colors.primary} style={styles.section}>WHEN THERE IS NO SIGNAL</Text>
        <RelaySetupCard />

        <Text variant="labelSm" color={colors.primary} style={styles.section}>CHECKING ON YOU</Text>
        <View style={styles.card}>
          {!ladderAllowed() ? <Text variant="bodyMd" style={styles.row}>Switched off for this app.</Text> : null}
          <View style={styles.row}>
            <View style={styles.text}>
              <Text variant="labelLg" style={styles.bold}>Ask if I stop during a journey</Text>
              <Text variant="bodyMd" color={colors['on-surface-variant']}>First question after (minutes): {minutes}. No answer: your contacts are texted. Applies from your next journey.</Text>
            </View>
            <Switch value={settings.stopChecks} onValueChange={(v) => save({ stopChecks: v })} trackColor={track} />
          </View>
          <View style={styles.row}>
            <View style={styles.text}>
              <Text variant="labelLg" style={styles.bold}>Ask if my journey looks wrong</Text>
              <Text variant="bodyMd" color={colors['on-surface-variant']}>You leave the route you chose, head the wrong way, are late, or your location goes quiet. No answer: your contacts are texted.</Text>
            </View>
            <Switch value={settings.routeChecks} onValueChange={(v) => save({ routeChecks: v })} trackColor={track} />
          </View>
          <View style={styles.row}>
            <View style={styles.text}>
              <Text variant="labelLg" style={styles.bold}>Text from this phone if I do not answer</Text>
              <Text variant="bodyMd" color={colors['on-surface-variant']}>Also for "Are you safe?" questions from the server. SMS charges may apply.</Text>
            </View>
            <Switch value={settings.backupSms} onValueChange={(v) => save({ backupSms: v })} trackColor={track} />
          </View>
        </View>

        <Text variant="labelSm" color={colors.primary} style={styles.section}>PINS {hasPin ? '(SET)' : '(NOT SET)'}</Text>
        <View style={[styles.card, styles.pad]}>
          <Text variant="bodyMd" color={colors['on-surface-variant']}>Your safety PIN means you are safe. Your duress PIN looks the same but silently texts your contacts: use it if someone forces you to answer. The text stays visible in your Messages app.</Text>
          <TextInput value={safe} onChangeText={(t) => setSafe(t.replace(/\D/g, '').slice(0, 8))} placeholder="Safety PIN (4 to 8 digits)" keyboardType="number-pad" secureTextEntry style={styles.input} />
          <TextInput value={duress} onChangeText={(t) => setDuress(t.replace(/\D/g, '').slice(0, 8))} placeholder="Duress PIN (different)" keyboardType="number-pad" secureTextEntry style={styles.input} />
          <View style={styles.buttons}>
            <TouchableOpacity style={styles.pill} onPress={savePins}><Text variant="labelMd" style={styles.pillText}>Save PINs</Text></TouchableOpacity>
            {hasPin ? <TouchableOpacity style={styles.pill} onPress={removePins}><Text variant="labelMd" style={styles.pillText}>Remove</Text></TouchableOpacity> : null}
          </View>
        </View>

        <Text variant="labelSm" color={colors.primary} style={styles.section}>EMERGENCY NUMBER (OPTIONAL)</Text>
        <View style={styles.card}>
          <View style={styles.pad}>
            <Text variant="bodyMd" color={colors['on-surface-variant']}>Also text this number when you do not answer. Empty and off by default. An SOS you press yourself goes to your contacts only. While testing, enter a team phone.</Text>
            <TextInput value={number} onChangeText={(t) => { setNumber(t); if (settings.emergencyTextEnabled) save({ emergencyTextEnabled: false }); }} placeholder="Number" keyboardType="phone-pad" style={styles.input} />
          </View>
          <View style={styles.row}>
            <View style={styles.text}><Text variant="labelLg" style={styles.bold}>Text this number automatically</Text></View>
            <Switch value={settings.emergencyTextEnabled} onValueChange={setEmergency} trackColor={track} />
          </View>
          <View style={styles.row}>
            <View style={styles.text}><Text variant="labelLg" style={styles.bold}>Only in Red zones</Text></View>
            <Switch value={settings.emergencyRedOnly} onValueChange={(v) => save({ emergencyRedOnly: v })} trackColor={track} />
          </View>
        </View>
      </ScrollView>
    </Screen>
  );
};

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', padding: spacing.md },
  section: { textTransform: 'uppercase', letterSpacing: 1, marginBottom: spacing.sm, marginLeft: spacing.sm, fontWeight: 'bold' },
  card: { backgroundColor: colors.white, borderRadius: shapes.roundedLg, marginBottom: spacing.xl, borderWidth: 1, borderColor: colors['outline-variant'], overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', padding: spacing.md, gap: 10 },
  pad: { padding: spacing.md, gap: 10 },
  text: { flex: 1 },
  bold: { fontWeight: 'bold' },
  input: { borderWidth: 1, borderColor: colors['outline-variant'], borderRadius: shapes.roundedLg, padding: spacing.sm },
  buttons: { flexDirection: 'row', gap: 8 },
  pill: { paddingVertical: 8, paddingHorizontal: 14, borderRadius: 999, borderWidth: 1, borderColor: colors.primary },
  pillText: { color: colors.primary, fontWeight: 'bold' },
});
