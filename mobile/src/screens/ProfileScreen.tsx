import DisplayNameProfile from '../components/DisplayNameProfile';
import OfflineSyncPanel from '../components/OfflineSyncPanel';
import { AdaptiveModal as Modal } from '../components/AdaptiveModal';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, Alert, ScrollView,
  TextInput,  ActivityIndicator, Image,
} from 'react-native';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { useAuth } from '../context/AuthContext';
import { useLang } from '../context/LanguageContext';
import { api } from '../services/api';
import { MaterialIcons } from '@expo/vector-icons';
import { Lang, t as translate } from '../services/i18n';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';

export default function ProfileScreen() {
  const navigation = useNavigation<any>(); // ✅ use any to avoid navigation type errors
  const { user, logout, refreshUser, isLogoutPending } = useAuth();
  const { lang, setLang, t } = useLang();
  const [tempUnit, setTempUnit] = useState<'celsius' | 'fahrenheit'>('celsius');
  const [editNameModalVisible, setEditNameModalVisible] = useState(false);
  const [passwordModalVisible, setPasswordModalVisible] = useState(false);
  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const owner = user?.id && user.companyId ? JSON.stringify([user.id, user.companyId]) : null;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const visit = useRef<object | null>(null);
  const uploadingVisit = useRef<object | null>(null);
  const avatarRevision = useRef(0);
  const [avatar, setAvatar] = useState<{ owner: string; url: string | null } | null>(null);
  const profilePic = avatar && avatar.owner === owner ? avatar.url : user?.profilePic ?? null;
  const [compensation,setCompensation]=useState<any>(null);
  const [profileError,setProfileError]=useState('');
  const [emailVerified, setEmailVerified] = useState<boolean | null>(null);
  const [verificationBusy, setVerificationBusy] = useState(false);
  useFocusEffect(useCallback(() => {
    let active = true;
    setEmailVerified(null);
    api.get<{verified:boolean}>('/auth/email-verification').then(result => { if (active) setEmailVerified(result.verified); }).catch(() => {});
    return () => { active = false; };
  }, [user?.id]));
  const sendVerification = async () => {
    setVerificationBusy(true);
    try {
      const result = await api.post<{message:string}>('/auth/email-verification', {});
      Alert.alert(t("Email verification"), result.message);
    } catch (cause: any) { Alert.alert(t("Email verification"), cause.message || t("Unable to send verification email.")); }
    finally { setVerificationBusy(false); }
  };

  useFocusEffect(useCallback(() => {
    if (!owner) return;
    const scope = {};
    const sessionCurrent = api.captureSessionGuard();
    const current = () => visit.current === scope && ownerRef.current === owner && sessionCurrent() && !isLogoutPending();
    visit.current = scope;
    setUploading(false);
    setCompensation(null);
    setProfileError('');
    const revision = avatarRevision.current;
    void api.captureAttachmentSession(user!.id, user!.companyId).then(session =>
      api.readOwnProfile<{user:any}>(session,current)).then(r => {
      if (!current() || r.user?.id !== user?.id) return;
      setCompensation(r.user);
      if (avatarRevision.current === revision && uploadingVisit.current !== scope) {
        const pic = r.user.profile_pic;
        if (pic === null || typeof pic === 'string') setAvatar({ owner, url:pic });
      }
    }).catch(() => {
      if (current()) setProfileError(t("Pay rate could not be loaded. Try reopening your profile."));
    });
    return () => { if (visit.current === scope) visit.current = null; };
  }, [owner, user?.id, isLogoutPending, t]));
  const [uploading, setUploading] = useState(false);
  const [editing, setEditing] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  useEffect(() => {
    api.get<{ success: boolean; temperature_unit: string }>(`/companies/${user?.companyId}/unit`)
      .then(res => setTempUnit(res.temperature_unit as any))
      .catch(() => {});
  }, []);

  const handleLanguageChange = async (newLang: Lang) => {
    try {
      await setLang(newLang);
      Alert.alert(translate('language_changed', newLang));
    } catch {
      Alert.alert(t('error'), t('Could not save language'));
    }
  };

  const handleUnitChange = async (unit: 'celsius' | 'fahrenheit') => {
    try {
      await api.put(`/companies/${user?.companyId}/temperature-unit`, { unit });
      setTempUnit(unit);
    } catch (e: any) { Alert.alert(t("Error"), e.message); }
  };

  const handleLogout = () => {
    Alert.alert(t('logout'), t('logout') + '?', [
      { text: t('cancel'), style: 'cancel' },
      { text: t('logout'), style: 'destructive', onPress: logout },
    ]);
  };

  const pickProfilePic = async () => {
    const scope = visit.current, id = user?.id, companyId = user?.companyId;
    if (!scope || !owner || !id || !companyId || uploadingVisit.current !== null || isLogoutPending()) return;
    const sessionCurrent = api.captureSessionGuard();
    const current = () => visit.current === scope && ownerRef.current === owner && sessionCurrent() && !isLogoutPending();
    uploadingVisit.current = scope;
    setUploading(true);
    try {
      const session = await api.captureAttachmentSession(id, companyId);
      if (!current()) return;
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true, aspect: [1, 1], quality: 0.8,
      });
      if (!current() || result.canceled || !result.assets[0]) return;
      const photo = await ImageManipulator.manipulateAsync(result.assets[0].uri,
        [{resize:{width:512}}], {compress:.85,format:ImageManipulator.SaveFormat.JPEG});
      if (!current()) return;
      const url = await api.saveProfilePhoto(session, photo.uri, current);
      if (!current()) return;
      avatarRevision.current++;
      setAvatar({ owner, url });
      // The upload is already confirmed; a failed refresh must not suggest
      // another upload. A reopened profile will fetch the saved picture again.
      void refreshUser().catch(() => undefined);
      Alert.alert(t("Success"), t("Profile picture updated"));
    } catch {
      if (current()) Alert.alert(t("Error"), t("Failed to upload profile picture"));
    } finally {
      if (uploadingVisit.current === scope) uploadingVisit.current = null;
      if (current()) setUploading(false);
    }
  };

  const saveName = async () => {
    if (!firstName.trim() || !lastName.trim()) {
      Alert.alert(t("Error"), t("First and last name are required"));
      return;
    }
    setEditing(true);
    try {
      await api.put('/users/profile', { firstName: firstName.trim(), lastName: lastName.trim() });
      await refreshUser();
      setEditNameModalVisible(false);
      Alert.alert(t("Success"), t("Name updated"));
    } catch (err) {
      Alert.alert(t("Error"), t("Failed to update name"));
    } finally {
      setEditing(false);
    }
  };

  const handleChangePassword = async () => {
    if (!currentPassword || !newPassword || !confirmPassword) {
      Alert.alert(t("Error"), t("All fields are required"));
      return;
    }
    if (newPassword !== confirmPassword) {
      Alert.alert(t("Error"), t("Passwords do not match"));
      return;
    }
    if (newPassword.length < 8 || newPassword.length > 72 || !/[a-zA-Z]/.test(newPassword) || !/[^a-zA-Z]/.test(newPassword)) {
      Alert.alert(t("Error"), t("Use 8 to 72 characters with letters and a number or symbol"));
      return;
    }
    setChangingPassword(true);
    try {
      await api.post('/auth/change-password', { currentPassword, newPassword });
      Alert.alert(t("Success"), t("Password changed successfully"));
      setPasswordModalVisible(false);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      Alert.alert(t("Error"), err.response?.data?.message || err.message || t("Failed to change password"));
    } finally {
      setChangingPassword(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <TouchableOpacity style={styles.backBtn} onPress={() => navigation.goBack()}>
        <MaterialIcons name="arrow-back" size={24} color="#FFF" />
      </TouchableOpacity>

      <View style={styles.userCard}>
        <TouchableOpacity onPress={pickProfilePic} disabled={uploading}>
          <View style={styles.avatarContainer}>
            {profilePic ? (
              <Image source={{ uri: profilePic }} style={styles.avatarImage} />
            ) : (
              <View style={styles.avatar}>
                <Text style={styles.avatarText}>
                  {user?.firstName?.charAt(0).toUpperCase()}{user?.lastName?.charAt(0).toUpperCase()}
                </Text>
              </View>
            )}
            <View style={styles.cameraIcon}>
              <MaterialIcons name="photo-camera" size={16} color="#FFF" />
            </View>
          </View>
        </TouchableOpacity>
        <Text style={styles.userName}>{user?.firstName} {user?.lastName}</Text>
        <Text style={styles.userEmail}>{user?.email}</Text>
        <Text style={styles.userEmail}>{emailVerified === null ? t("Email verification status unavailable") : emailVerified ? t("Email verified") : t("Email not verified")}</Text>
        {emailVerified === false && <TouchableOpacity accessibilityRole="button" disabled={verificationBusy} style={styles.editNameBtn} onPress={sendVerification}>
          <Text style={styles.editNameText}>{verificationBusy ? t("Sending\u2026") : t("Send verification email")}</Text>
        </TouchableOpacity>}
        <View style={styles.roleBadge}>
          <Text style={styles.roleText}>{t(`role_${user?.role}`)}</Text>
        </View>
        <TouchableOpacity style={styles.editNameBtn} onPress={() => setEditNameModalVisible(true)}>
          <MaterialIcons name="edit" size={16} color="#00D4FF" />
          <Text style={styles.editNameText}>{t("Edit Name")}</Text>
        </TouchableOpacity>
      </View>

      {user?.id && user.companyId && <DisplayNameProfile key={owner} ownerId={user.id}
        companyId={user.companyId} isLogoutPending={isLogoutPending} />}
      <View style={styles.actionBtn}><View style={{flex:1}}><Text style={styles.userName}>{t("My pay rate")}</Text><Text style={{color:'#00D4FF',fontSize:20,marginTop:8}}>{compensation===null ? (profileError?t('Unavailable'):t('Loading...')) : compensation?.current_rate == null ? t("Not set - contact your manager") : `$${Number(compensation.current_rate).toFixed(2)}/hr`}</Text>{compensation?.rate_effective_date && <Text style={styles.userEmail}>{t("Effective")} {String(compensation.rate_effective_date).slice(0,10)}</Text>}<Text style={styles.userEmail}>{t("Payroll uses the rate effective on each work date.")}</Text>{compensation?.scheduled_rates?.map((r:any,i:number)=><Text key={i} style={styles.userEmail}>{t('Scheduled: {rate}/hr from {date}',{rate:'$'+Number(r.hourly_rate).toFixed(2),date:String(r.effective_date).slice(0,10)})}</Text>)}{profileError?<Text style={{color:'#FF718B'}}>{profileError}</Text>:null}</View></View>
      <Text style={styles.sectionTitle}>{t('language')}</Text>
      <View style={styles.languageRow}>
        {(['en','es','fr'] as Lang[]).map(l => (
          <TouchableOpacity key={l} style={[styles.langBtn, lang === l && styles.langBtnActive]} onPress={() => handleLanguageChange(l)}>
            <Text style={[styles.langBtnText, lang === l && styles.langBtnTextActive]}>{t(l === 'en' ? 'english' : l === 'es' ? 'spanish' : 'french')}</Text>
          </TouchableOpacity>
        ))}
      </View>

      <Text style={styles.sectionTitle}>{t("Temperature Unit")}</Text>
      <View style={styles.languageRow}>
        <TouchableOpacity style={[styles.langBtn, tempUnit === 'celsius' && styles.langBtnActive]} onPress={() => handleUnitChange('celsius')}>
          <Text style={[styles.langBtnText, tempUnit === 'celsius' && styles.langBtnTextActive]}>°C</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.langBtn, tempUnit === 'fahrenheit' && styles.langBtnActive]} onPress={() => handleUnitChange('fahrenheit')}>
          <Text style={[styles.langBtnText, tempUnit === 'fahrenheit' && styles.langBtnTextActive]}>°F</Text>
        </TouchableOpacity>
      </View>

      <TouchableOpacity style={styles.actionBtn} onPress={() => setPasswordModalVisible(true)}>
        <MaterialIcons name="lock-outline" size={20} color="#FFF" />
        <Text style={styles.actionText}>{t("Change Password")}</Text>
      </TouchableOpacity>

      <OfflineSyncPanel />

      {/* ----- Subscription Button (boss/manager only) ----- */}
      {(user?.role === 'boss' || user?.role === 'manager') && (
        <TouchableOpacity style={[styles.actionBtn, { borderColor: '#00D4FF', marginTop: 8 }]} onPress={() => navigation.navigate("Subscription")}>
          <MaterialIcons name="stars" size={20} color="#00D4FF" />
          <Text style={[styles.actionText, { color: '#00D4FF' }]}>{t("Subscription Plans")}</Text>
        </TouchableOpacity>
      )}

      {/* ----- Privacy Policy (required by Apple) ----- */}
      <TouchableOpacity style={styles.actionBtn} onPress={() => navigation.navigate('WebView', { url: 'https://futurejobsproai.com/privacy', title: t("Privacy Policy") })}>
        <MaterialIcons name="privacy-tip" size={20} color="#00D4FF" />
        <Text style={[styles.actionText, { color: '#00D4FF' }]}>{t("Privacy Policy")}</Text>
      </TouchableOpacity>

      {/* ----- Terms of Use (required by Apple) ----- */}
      <TouchableOpacity style={styles.actionBtn} onPress={() => navigation.navigate('WebView', { url: 'https://futurejobsproai.com/terms', title: t("Terms of Use") })}>
        <MaterialIcons name="description" size={20} color="#00D4FF" />
        <Text style={[styles.actionText, { color: '#00D4FF' }]}>{t("Terms of Use")}</Text>
      </TouchableOpacity>

      <TouchableOpacity style={styles.logoutBtn} onPress={handleLogout}>
        <MaterialIcons name="logout" size={20} color="#F44336" />
        <Text style={styles.logoutText}>{t('logout')}</Text>
      </TouchableOpacity>

      <Text style={styles.footer}>Future Jobs Pro AI – Samuel B.</Text>

      {/* Edit Name Modal */}
      <Modal visible={editNameModalVisible} onRequestClose={() => setEditNameModalVisible(false)} animationType="slide" transparent>
        <View style={styles.modalOverlay}>
          <ScrollView style={{ flexGrow: 0, maxHeight: '100%' }} contentContainerStyle={styles.modalContent} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
            <Text style={styles.modalTitle}>{t("Edit Name")}</Text>
            <TextInput
              style={styles.input}
              placeholder={t("First Name")}
              placeholderTextColor="#888"
              value={firstName}
              onChangeText={setFirstName}
            />
            <TextInput
              style={styles.input}
              placeholder={t("Last Name")}
              placeholderTextColor="#888"
              value={lastName}
              onChangeText={setLastName}
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={[styles.btn, styles.cancelBtn]} onPress={() => setEditNameModalVisible(false)}>
                <Text style={styles.btnText}>{t("Cancel")}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.btn, styles.saveBtn]} onPress={saveName} disabled={editing}>
                <Text style={[styles.btnText, { color: '#0A0A0A' }]}>{editing ? t("Saving...") : t("Save")}</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>

      {/* Change Password Modal */}
      <Modal visible={passwordModalVisible} onRequestClose={() => setPasswordModalVisible(false)} animationType="slide" transparent>
        <View style={styles.modalOverlay}>
          <ScrollView style={{ flexGrow: 0, maxHeight: '100%' }} contentContainerStyle={styles.modalContent} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
            <Text style={styles.modalTitle}>{t("Change Password")}</Text>
            <TextInput
              style={styles.input}
              placeholder={t("Current Password")}
              placeholderTextColor="#888"
              secureTextEntry
              value={currentPassword}
              onChangeText={setCurrentPassword}
            />
            <TextInput
              style={styles.input}
              placeholder={t("Use 8 to 72 characters with letters and a number or symbol")}
              placeholderTextColor="#888"
              secureTextEntry
              value={newPassword}
              onChangeText={setNewPassword}
            />
            <TextInput
              style={styles.input}
              placeholder={t("Confirm New Password")}
              placeholderTextColor="#888"
              secureTextEntry
              value={confirmPassword}
              onChangeText={setConfirmPassword}
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={[styles.btn, styles.cancelBtn]} onPress={() => setPasswordModalVisible(false)}>
                <Text style={styles.btnText}>{t("Cancel")}</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.btn, styles.saveBtn]} onPress={handleChangePassword} disabled={changingPassword}>
                <Text style={[styles.btnText, { color: '#0A0A0A' }]}>{changingPassword ? t("Changing...") : t("Update")}</Text>
              </TouchableOpacity>
            </View>
          </ScrollView>
        </View>
      </Modal>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0A0A' },
  content: { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 40 },
  backBtn: { minWidth: 48, minHeight: 48, justifyContent: 'center', marginBottom: 20 },
  userCard: { alignItems: 'center', marginBottom: 40 },
  avatarContainer: { position: 'relative', marginBottom: 12 },
  avatar: { width: 100, height: 100, borderRadius: 50, backgroundColor: '#00D4FF', justifyContent: 'center', alignItems: 'center' },
  avatarImage: { width: 100, height: 100, borderRadius: 50 },
  avatarText: { color: '#0A0A0A', fontSize: 36, fontWeight: 'bold' },
  cameraIcon: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    backgroundColor: '#00D4FF',
    borderRadius: 15,
    padding: 6,
    borderWidth: 2,
    borderColor: '#0A0A0A',
  },
  userName: { color: '#FFF', fontSize: 22, fontWeight: 'bold' },
  userEmail: { color: '#888', fontSize: 14, marginTop: 4 },
  roleBadge: { marginTop: 10, backgroundColor: '#00D4FF20', paddingHorizontal: 16, paddingVertical: 6, borderRadius: 20 },
  roleText: { color: '#00D4FF', fontSize: 14, fontWeight: '600' },
  editNameBtn: { flexDirection: 'row', alignItems: 'center', marginTop: 8 },
  editNameText: { color: '#00D4FF', fontSize: 14, marginLeft: 4 },
  sectionTitle: { color: '#FFF', fontSize: 18, fontWeight: '600', marginBottom: 16, marginTop: 20 },
  languageRow: { flexDirection: 'row', gap: 10, marginBottom: 20 },
  langBtn: { flex: 1, paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: '#333', alignItems: 'center' },
  langBtnActive: { backgroundColor: '#00D4FF', borderColor: '#00D4FF' },
  langBtnText: { color: '#888', fontSize: 15, fontWeight: '500' },
  langBtnTextActive: { color: '#0A0A0A', fontWeight: '600' },
  actionBtn: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1A1A1A', padding: 16, borderRadius: 12, marginTop: 10, borderWidth: 1, borderColor: '#333' },
  actionText: { color: '#FFF', fontSize: 16, marginLeft: 12 },
  logoutBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', paddingVertical: 16, borderRadius: 12, borderWidth: 1, borderColor: '#F4433640', marginTop: 10, marginBottom: 30 },
  logoutText: { color: '#F44336', fontSize: 16, fontWeight: '600', marginLeft: 8 },
  footer: { color: '#555', fontSize: 12, textAlign: 'center' },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'center', padding: 20 },
  modalContent: { backgroundColor: '#1A1A1A', borderRadius: 16, padding: 24 },
  modalTitle: { color: '#FFF', fontSize: 20, fontWeight: 'bold', marginBottom: 20 },
  input: { backgroundColor: '#0A0A0A', borderRadius: 10, padding: 12, color: '#FFF', borderWidth: 1, borderColor: '#333', marginBottom: 12 },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 12, marginTop: 8 },
  btn: { paddingVertical: 10, paddingHorizontal: 20, borderRadius: 10 },
  cancelBtn: { borderWidth: 1, borderColor: '#888' },
  saveBtn: { backgroundColor: '#00D4FF' },
  btnText: { color: '#FFF', fontWeight: '600', fontSize: 16 },
});
