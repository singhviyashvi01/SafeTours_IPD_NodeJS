import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, TextInput, TouchableOpacity, View } from 'react-native';
import { Text } from './Text';
import { safetyPin } from '../services/safetyPin';

/**
 * "Enter your PIN" after "I'm safe". The safety PIN and the duress PIN are accepted in exactly the same way: nothing
 * on screen may show which one was typed.
 */
export const SafetyPinModal = ({ visible, onResult, onCancel }) => {
  const [pin, setPin] = useState('');
  const [wrong, setWrong] = useState(false);
  useEffect(() => {
    if (!visible) {
      setPin('');
      setWrong(false);
    }
  }, [visible]);

  const submit = async () => {
    const kind = await safetyPin.check(pin);
    setPin('');
    if (kind) onResult(kind);
    else setWrong(true);
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={styles.overlay}>
        <View style={styles.card}>
          <Text style={styles.title}>Enter your PIN</Text>
          <TextInput
            value={pin}
            onChangeText={(t) => { setPin(t.replace(/\D/g, '').slice(0, 8)); setWrong(false); }}
            keyboardType="number-pad"
            secureTextEntry
            autoFocus
            onSubmitEditing={submit}
            style={styles.input}
          />
          {wrong ? <Text style={styles.wrong}>Wrong PIN. The timer is still running.</Text> : null}
          <TouchableOpacity style={styles.ok} onPress={submit} accessibilityRole="button">
            <Text style={styles.okText}>OK</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={onCancel} accessibilityRole="button">
            <Text style={styles.back}>Back</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  overlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', alignItems: 'center', justifyContent: 'center', padding: 24 },
  card: { backgroundColor: '#fff', borderRadius: 16, padding: 20, alignSelf: 'stretch', alignItems: 'center', gap: 12 },
  title: { fontSize: 20, fontWeight: '800', color: '#211a16' },
  input: { alignSelf: 'stretch', borderWidth: 1, borderColor: '#d8c2b8', borderRadius: 10, padding: 12, fontSize: 24, textAlign: 'center', letterSpacing: 6 },
  wrong: { color: '#ba1a1a' },
  ok: { alignSelf: 'stretch', backgroundColor: '#1b8a3a', borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  okText: { color: '#fff', fontSize: 18, fontWeight: '800' },
  back: { color: '#54433b', paddingVertical: 4 },
});
