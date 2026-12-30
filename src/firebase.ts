import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  setLogLevel,
  where,
  type Firestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const hasValidFirebaseConfig = Boolean(
  firebaseConfig?.projectId &&
    firebaseConfig?.apiKey &&
    firebaseConfig?.firestoreDatabaseId &&
    firebaseConfig.projectId !== 'remixed-project-id',
);

const app = initializeApp(firebaseConfig);

// Use standard Firestore initialization with the provisioned named database.
// Firebase JS SDK v13 enables experimentalAutoDetectLongPolling by default,
// avoiding forced XHR long-polling failures while still adapting to proxies.
export const db: Firestore = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

// Startup connectivity verification against provisioned Firestore database
let connectionChecked = false;
let onlineRetryScheduled = false;

export async function testConnection(): Promise<void> {
  if (connectionChecked) return;
  if (!hasValidFirebaseConfig) {
    connectionChecked = true;
    console.error('Please check your Firebase configuration.');
    return;
  }
  if (typeof window !== 'undefined' && typeof navigator !== 'undefined' && navigator.onLine === false) {
    if (!onlineRetryScheduled) {
      onlineRetryScheduled = true;
      window.addEventListener(
        'online',
        () => {
          onlineRetryScheduled = false;
          void testConnection();
        },
        { once: true },
      );
    }
    return;
  }

  connectionChecked = true;
  // Suppress @firebase/firestore's internal OnlineStateTracker console.error during
  // the initial boot probe so a transient browser/proxy WebChannel hiccup does not
  // surface as an unhandled error banner; restore normal error logging immediately after.
  setLogLevel('silent');
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    const code = (error as { code?: string })?.code;
    const message = error instanceof Error ? error.message : String(error);
    // Reaching the backend with permission-denied confirms live connectivity & active rules.
    if (code === 'permission-denied') return;
    if (code === 'not-found') {
      console.error('Please check your Firebase configuration: Cloud Firestore database not found.');
      return;
    }
    if (code === 'unavailable' || message.includes('the client is offline')) {
      console.warn(
        'Cloud Firestore is temporarily unreachable; operating in offline mode until connectivity resumes.',
      );
    }
  } finally {
    setLogLevel('error');
  }
}

export async function signInWithGooglePopup(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth);
}

// Blueprint-synchronized defensive payload constraints (matching firebase-blueprint.json)
const BLUEPRINT_ID_PATTERN = /^[a-zA-Z0-9_-]+$/;
const BLUEPRINT_DATE_PATTERN = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;

export function isValidBlueprintId(value: string): boolean {
  return value.length >= 1 && value.length <= 128 && BLUEPRINT_ID_PATTERN.test(value);
}

export function sanitizeBlueprintString(value: string, maxLength: number): string {
  return value.trim().slice(0, maxLength);
}

export async function syncVerifiedUserProfile(params: {
  schoolId: string;
  displayName?: string;
  phone?: string;
  staffCode?: string;
}): Promise<void> {
  const user = auth.currentUser;
  if (!user || !user.emailVerified) return;
  if (!isValidBlueprintId(user.uid) || !isValidBlueprintId(params.schoolId)) {
    throw new Error('Invalid user or school identifier format.');
  }

  const publicPath = `users/${user.uid}`;
  const displayName = sanitizeBlueprintString(
    params.displayName || user.displayName || 'School Staff',
    120,
  );
  try {
    await setDoc(
      doc(db, 'users', user.uid),
      {
        uid: user.uid,
        displayName: displayName || 'School Staff',
        schoolId: params.schoolId,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
      { merge: true },
    );
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, publicPath);
  }

  if (user.email) {
    const privatePath = `users/${user.uid}/private/profile`;
    const privatePayload: Record<string, unknown> = {
      uid: user.uid,
      email: sanitizeBlueprintString(user.email, 254),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (params.phone && params.phone.trim().length >= 5) {
      privatePayload.phone = sanitizeBlueprintString(params.phone, 32);
    }
    if (params.staffCode && isValidBlueprintId(params.staffCode.trim()) && params.staffCode.trim().length >= 2) {
      privatePayload.staffCode = sanitizeBlueprintString(params.staffCode, 64);
    }
    try {
      await setDoc(doc(db, 'users', user.uid, 'private', 'profile'), privatePayload, { merge: true });
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, privatePath);
    }
  }
}

export async function listOwnSchoolAttendanceSnapshots(schoolId: string): Promise<Array<Record<string, unknown>>> {
  const uid = auth.currentUser?.uid;
  if (!uid || !isValidBlueprintId(schoolId)) return [];
  const pathForList = `schools/${schoolId}/attendanceRecords`;
  try {
    const q = query(
      collection(db, 'schools', schoolId, 'attendanceRecords'),
      where('teacherUid', '==', uid),
      limit(50),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, pathForList);
  }
}

export async function saveOwnAttendanceSnapshot(params: {
  schoolId: string;
  recordId: string;
  attendanceDate: string;
  verificationState:
    | 'GEOLOCATION_ARRIVED'
    | 'WORKSTATION_ACTIVATED'
    | 'ATTENDANCE_VERIFIED'
    | 'PENDING_RECONCILIATION'
    | 'BIOMETRICALLY_CORROBORATED'
    | 'ATTENDANCE_EXCEPTION';
  classification:
    | 'PRESENT'
    | 'EARLY_ARRIVAL'
    | 'ON_TIME'
    | 'LATE_ARRIVAL'
    | 'ABSENT'
    | 'AUTHORISED_OFF_SITE'
    | 'UNAUTHORISED_DEPARTURE'
    | 'EARLY_DEPARTURE'
    | 'WORKSTATION_BREACH'
    | 'LOCATION_UNAVAILABLE'
    | 'PENDING_VERIFICATION'
    | 'ADMINISTRATIVE_REVIEW'
    | 'INCOMPLETE_WORKSTATION_CLOSURE'
    | 'APPROVED_LEAVE';
  status: 'OPEN' | 'PENDING_REVIEW' | 'CLOSED';
  note?: string;
}): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (!uid || !auth.currentUser?.emailVerified) return;
  if (!isValidBlueprintId(params.schoolId) || !isValidBlueprintId(params.recordId)) {
    throw new Error('Invalid attendance document identifier.');
  }
  if (!BLUEPRINT_DATE_PATTERN.test(params.attendanceDate)) {
    throw new Error('Attendance date must match YYYY-MM-DD.');
  }
  const docPath = `schools/${params.schoolId}/attendanceRecords/${params.recordId}`;
  const payload: Record<string, unknown> = {
    schoolId: params.schoolId,
    teacherUid: uid,
    attendanceDate: params.attendanceDate,
    verificationState: params.verificationState,
    classification: params.classification,
    status: params.status,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (params.note !== undefined) {
    payload.note = sanitizeBlueprintString(params.note, 500);
  }
  try {
    await setDoc(doc(db, 'schools', params.schoolId, 'attendanceRecords', params.recordId), payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, docPath);
  }
}
