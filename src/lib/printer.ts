import type { Cafe, CafeSettings, Order, PrinterMode } from '../types/models';
import {
  formatDateTime,
  printThermalBill,
  printThermalKot,
  printThermalRegisterPdf,
} from './formatters';

export interface ActivePrinterState {
  connected: boolean;
  mode: PrinterMode;
  deviceName: string;
  reconnecting?: boolean;
  canQuickReconnect?: boolean;
  lastError?: string;
}

interface UsbEndpointLike {
  endpointNumber: number;
  direction: string;
  type: string;
}

interface UsbDeviceLike {
  productName?: string;
  manufacturerName?: string;
  opened: boolean;
  configuration?: {
    interfaces: {
      interfaceNumber: number;
      alternate: { endpoints: UsbEndpointLike[] };
    }[];
  };
  open: () => Promise<void>;
  close: () => Promise<void>;
  selectConfiguration: (num: number) => Promise<void>;
  claimInterface: (num: number) => Promise<void>;
  transferOut: (endpointNumber: number, data: BufferSource) => Promise<unknown>;
}

interface BleCharacteristicLike {
  uuid?: string;
  properties: { write?: boolean; writeWithoutResponse?: boolean };
  writeValue: (val: BufferSource) => Promise<void>;
  writeValueWithResponse?: (val: BufferSource) => Promise<void>;
  writeValueWithoutResponse?: (val: BufferSource) => Promise<void>;
}

interface BleServiceLike {
  uuid?: string;
  getCharacteristics: () => Promise<BleCharacteristicLike[]>;
}

interface BleServerLike {
  getPrimaryServices: () => Promise<BleServiceLike[]>;
  getPrimaryService?: (uuid: string) => Promise<BleServiceLike>;
}

interface BleDeviceLike {
  id?: string;
  name?: string;
  addEventListener?: (event: string, listener: () => void) => void;
  removeEventListener?: (event: string, listener: () => void) => void;
  gatt?: {
    connected: boolean;
    connect: () => Promise<BleServerLike>;
    disconnect: () => void;
  };
}

// Strict priority order of ESC/POS thermal printer BLE *data* services
// (Xprinter, Goojprt, Munbyn, RPP02N, PT-210, Rongta, Epson, Star, Nordic UART, etc.)
const PRINTER_DATA_SERVICE_PRIORITY = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '0000e0ff-0000-1000-8000-00805f9b34fb',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];

const COMMON_BLE_SERVICES = [
  ...PRINTER_DATA_SERVICE_PRIORITY,
  '0000180f-0000-1000-8000-00805f9b34fb',
  '0000180a-0000-1000-8000-00805f9b34fb',
];

// Never bind printing output to standard metadata/system BLE services
const IGNORED_BLE_SERVICES = new Set([
  '00001800-0000-1000-8000-00805f9b34fb',
  '00001801-0000-1000-8000-00805f9b34fb',
  '00001802-0000-1000-8000-00805f9b34fb',
  '00001803-0000-1000-8000-00805f9b34fb',
  '0000180a-0000-1000-8000-00805f9b34fb',
  '0000180f-0000-1000-8000-00805f9b34fb',
  '00001811-0000-1000-8000-00805f9b34fb',
]);

const LAST_BT_STORAGE_KEY = 'cremastamp_last_bt_printer';
const RECONNECT_BACKOFF_MS = [1000, 1800, 3000, 4500, 6000, 8000, 8000, 8000];
const HEALTH_CHECK_INTERVAL_MS = 10_000;
const BLE_MIN_INTER_JOB_GAP_IOS_MS = 1200;
const BLE_MIN_INTER_JOB_GAP_MS = 950;
const BLE_DISCONNECT_SETTLE_MS = 450;

let btDevice: BleDeviceLike | null = null;
let btCharacteristic: BleCharacteristicLike | null = null;
let btServiceUuid = '';
let btCharUuid = '';
let btInitializedOnce = false;
let btForceWriteWithoutResponse = false;
let userDisconnectedBt = false;
let btReconnecting = false;
let btReconnectTimer: number | null = null;
let btReconnectAttempt = 0;
let btReconnectPromise: Promise<boolean> | null = null;
let btLastError = '';
let btLastDisconnectAt = 0;
let btLastJobFinishedAt = 0;
let btWakeListenersBound = false;
let btHealthTimer: number | null = null;
let btAutoRestoreAttempted = false;
const btDisconnectHandlerAttached = new WeakSet<BleDeviceLike>();

let usbDevice: UsbDeviceLike | null = null;
let usbEndpointNumber: number | null = null;

// Serializes all BLE/USB writes so back-to-back Bill + KOT jobs never interleave bytes
let hardwareWriteQueue: Promise<unknown> = Promise.resolve();

const listeners = new Set<(state: ActivePrinterState) => void>();

function saveLastBtMeta(device: BleDeviceLike) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      LAST_BT_STORAGE_KEY,
      JSON.stringify({ id: device.id || '', name: device.name || '' })
    );
  } catch {
    // ignore storage errors (private mode / quota)
  }
}

function readLastBtMeta(): { id: string; name: string } | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(LAST_BT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { id?: string; name?: string };
    return { id: String(parsed?.id || ''), name: String(parsed?.name || '') };
  } catch {
    return null;
  }
}

function clearLastBtMeta() {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(LAST_BT_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function clearReconnectTimer() {
  if (btReconnectTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(btReconnectTimer);
    btReconnectTimer = null;
  }
}

function startHealthTimer() {
  if (btHealthTimer !== null || typeof window === 'undefined') return;
  btHealthTimer = window.setInterval(() => {
    if (!btDevice || userDisconnectedBt) {
      stopHealthTimer();
      return;
    }
    if (!btDevice.gatt?.connected || !btCharacteristic) {
      if (!btReconnecting && btReconnectTimer === null) {
        void reconnectBluetoothDeviceInternal(true);
      }
    }
  }, HEALTH_CHECK_INTERVAL_MS);
}

function stopHealthTimer() {
  if (btHealthTimer !== null && typeof window !== 'undefined') {
    window.clearInterval(btHealthTimer);
    btHealthTimer = null;
  }
}

function notifyListeners() {
  const snap = getActivePrinterState();
  listeners.forEach((fn) => fn(snap));
}

export function subscribePrinterState(fn: (state: ActivePrinterState) => void): () => void {
  listeners.add(fn);
  fn(getActivePrinterState());
  bindWakeListeners();
  if (!btAutoRestoreAttempted) {
    btAutoRestoreAttempted = true;
    void tryAutoRestoreBluetoothPrinter();
  }
  return () => listeners.delete(fn);
}

export function getActivePrinterState(): ActivePrinterState {
  if (btDevice?.gatt?.connected && btCharacteristic) {
    return {
      connected: true,
      mode: 'bluetooth',
      deviceName: btDevice.name || 'Bluetooth Thermal Printer',
      reconnecting: false,
      canQuickReconnect: false,
    };
  }
  if (usbDevice?.opened && usbEndpointNumber !== null) {
    return {
      connected: true,
      mode: 'usb',
      deviceName:
        [usbDevice.manufacturerName, usbDevice.productName].filter(Boolean).join(' ') ||
        'USB Thermal Printer',
      reconnecting: false,
      canQuickReconnect: false,
    };
  }
  if (btDevice && !userDisconnectedBt) {
    return {
      connected: false,
      mode: 'bluetooth',
      deviceName: btDevice.name || 'Bluetooth Thermal Printer',
      reconnecting: btReconnecting,
      canQuickReconnect: true,
      lastError: btLastError || undefined,
    };
  }
  const saved = readLastBtMeta();
  return {
    connected: false,
    mode: 'none',
    deviceName: '',
    reconnecting: btReconnecting,
    canQuickReconnect: Boolean(saved?.id || saved?.name) && canUseGetDevices(),
    lastError: btLastError || undefined,
  };
}

interface PermissionsPolicyLike {
  allowsFeature?: (feature: string) => boolean;
}

function getDocumentPolicy(): PermissionsPolicyLike | null {
  if (typeof document === 'undefined') return null;
  const doc = document as unknown as {
    permissionsPolicy?: PermissionsPolicyLike;
    featurePolicy?: PermissionsPolicyLike;
  };
  return doc.permissionsPolicy || doc.featurePolicy || null;
}

export function isEmbeddedFrame(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iphone|ipad|ipod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh UA with touch points
  if (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1) return true;
  return false;
}

export function isBluefyBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /bluefy/i.test(navigator.userAgent || '') || (isIosDevice() && isWebBluetoothSupported());
}

export function isWebBluetoothSupported(): boolean {
  return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
}

export function isWebUsbSupported(): boolean {
  return typeof navigator !== 'undefined' && 'usb' in navigator;
}

export function isBluetoothAllowedByPolicy(): boolean {
  if (!isWebBluetoothSupported()) return false;
  const policy = getDocumentPolicy();
  if (policy?.allowsFeature) {
    try {
      return policy.allowsFeature('bluetooth');
    } catch {
      return true;
    }
  }
  return true;
}

export function isUsbAllowedByPolicy(): boolean {
  if (!isWebUsbSupported()) return false;
  const policy = getDocumentPolicy();
  if (policy?.allowsFeature) {
    try {
      return policy.allowsFeature('usb');
    } catch {
      return true;
    }
  }
  return true;
}

export function getPrinterCapabilityStatus() {
  const bluetoothSupported = isWebBluetoothSupported();
  const usbSupported = isWebUsbSupported();
  const bluetoothAllowed = isBluetoothAllowedByPolicy();
  const usbAllowed = isUsbAllowedByPolicy();
  return {
    bluetoothSupported,
    bluetoothAllowed,
    usbSupported,
    usbAllowed,
    isIos: isIosDevice(),
    isBluefy: isBluefyBrowser(),
    embedded: isEmbeddedFrame(),
    blockedByPolicy:
      (bluetoothSupported && !bluetoothAllowed) || (usbSupported && !usbAllowed),
  };
}

function formatHardwareError(err: unknown, channel: 'Bluetooth' | 'USB'): Error {
  const msg = err instanceof Error ? err.message : String(err || '');
  const lower = msg.toLowerCase();
  if (
    lower.includes('permissions policy') ||
    lower.includes('feature policy') ||
    lower.includes('disallowed') ||
    (err as { name?: string })?.name === 'SecurityError'
  ) {
    return new Error(
      `${channel} access is blocked inside this embedded preview frame. Open CremaStamp directly in a new Chrome/Edge tab${isIosDevice() ? ' (or Bluefy on iPhone/iPad)' : ''} to pair your ${channel} thermal printer, or use Print Sheet / PDF mode here.`
    );
  }
  if ((err as { name?: string })?.name === 'NotFoundError' || lower.includes('cancelled')) {
    return new Error(`No ${channel} printer selected.`);
  }
  if (lower.includes('gatt') && isIosDevice()) {
    return new Error(
      'Bluetooth connection dropped on iOS. Keep the printer powered on & close by, make sure it is not locked to another app, then tap Connect Bluetooth Printer again.'
    );
  }
  return err instanceof Error ? err : new Error(`${channel} connection failed.`);
}

function canUseGetDevices(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as unknown as {
    bluetooth?: { getDevices?: () => Promise<BleDeviceLike[]> };
  };
  return typeof nav.bluetooth?.getDevices === 'function';
}

async function discoverWritableCharacteristic(
  server: BleServerLike,
  preferredServiceUuid = '',
  preferredCharUuid = ''
): Promise<{ characteristic: BleCharacteristicLike; serviceUuid: string; charUuid: string } | null> {
  const norm = (u?: string) => {
    const raw = String(u || '').trim().toLowerCase();
    if (/^[0-9a-f]{4}$/.test(raw)) return `0000${raw}-0000-1000-8000-00805f9b34fb`;
    if (/^[0-9a-f]{8}$/.test(raw)) return `${raw}-0000-1000-8000-00805f9b34fb`;
    return raw;
  };

  // Fast path on reconnect: try the exact service & characteristic that already worked
  if (preferredServiceUuid && server.getPrimaryService) {
    try {
      const svc = await server.getPrimaryService(preferredServiceUuid);
      const chars = await svc.getCharacteristics();
      const exact = preferredCharUuid
        ? chars.find((c) => norm(c.uuid) === norm(preferredCharUuid) && (c.properties?.write || c.properties?.writeWithoutResponse))
        : null;
      if (exact) {
        return {
          characteristic: exact,
          serviceUuid: norm(svc.uuid || preferredServiceUuid),
          charUuid: norm(exact.uuid),
        };
      }
    } catch {
      // Fall through to full scan
    }
  }

  // Some iOS Bluefy builds need explicit per-UUID lookup if getPrimaryServices() returns empty or fails
  let services: BleServiceLike[] = [];
  try {
    services = await server.getPrimaryServices();
  } catch {
    services = [];
  }

  if (services.length === 0 && server.getPrimaryService) {
    for (const uuid of PRINTER_DATA_SERVICE_PRIORITY) {
      try {
        const svc = await server.getPrimaryService(uuid);
        if (svc) services.push(svc);
      } catch {
        // Service not present on this printer
      }
    }
  }

  // Filter out standard metadata/system services so we never write to Device Info / Battery / Generic Access
  const dataServices = services.filter((s) => !IGNORED_BLE_SERVICES.has(norm(s.uuid)));
  const pool = dataServices.length > 0 ? dataServices : services;

  // Score candidates strictly:
  //   1. Known thermal printer data service > unknown custom service
  //   2. `write` (WITH response / hardware ACK flow control!) > `writeWithoutResponse` (no flow control!)
  let best: {
    score: number;
    characteristic: BleCharacteristicLike;
    serviceUuid: string;
    charUuid: string;
  } | null = null;

  for (const svc of pool) {
    const svcUuid = norm(svc.uuid);
    const priorityIdx = PRINTER_DATA_SERVICE_PRIORITY.indexOf(svcUuid);
    const svcScore = priorityIdx >= 0 ? (PRINTER_DATA_SERVICE_PRIORITY.length - priorityIdx) * 10 : 1;
    try {
      const chars = await svc.getCharacteristics();
      for (const c of chars) {
        const canWrite = Boolean(c.properties?.write);
        const canNoResp = Boolean(c.properties?.writeWithoutResponse);
        if (!canWrite && !canNoResp) continue;
        // Prefer flow-controlled `write` (ACK) strongly over `writeWithoutResponse`
        // to stop cheap 58mm printers from overflowing their buffer and dropping on Bill #2!
        const modeScore = canWrite && canNoResp ? 6 : canWrite ? 5 : 2;
        const score = svcScore + modeScore;
        if (!best || score > best.score) {
          best = {
            score,
            characteristic: c,
            serviceUuid: svcUuid,
            charUuid: norm(c.uuid),
          };
        }
      }
    } catch {
      // Ignore unreadable GATT service
    }
  }

  if (!best) return null;
  return {
    characteristic: best.characteristic,
    serviceUuid: best.serviceUuid,
    charUuid: best.charUuid,
  };
}

function attachDisconnectListener(device: BleDeviceLike) {
  if (btDisconnectHandlerAttached.has(device)) return;
  btDisconnectHandlerAttached.add(device);
  device.addEventListener?.('gattserverdisconnected', () => {
    if (btDevice !== device) return;
    btCharacteristic = null;
    btInitializedOnce = false;
    btLastDisconnectAt = Date.now();
    if (userDisconnectedBt) {
      notifyListeners();
      return;
    }
    // Keep btDevice intact so silent auto-reconnect & pre-print reconnect work without re-pairing!
    notifyListeners();
    scheduleAutoReconnect();
  });
}

function scheduleAutoReconnect() {
  if (!btDevice || userDisconnectedBt || typeof window === 'undefined') return;
  if (btReconnectTimer !== null || btReconnectPromise) return;
  if (btReconnectAttempt >= RECONNECT_BACKOFF_MS.length) {
    // Stop aggressive retries after exhausting backoff; health check, tab wake, or next Print still retries!
    btLastError = 'Printer link paused. Keep printer powered on — it will reconnect automatically when you print or tap Reconnect Now.';
    notifyListeners();
    return;
  }
  const delay = RECONNECT_BACKOFF_MS[btReconnectAttempt];
  btReconnectAttempt += 1;
  btReconnectTimer = window.setTimeout(() => {
    btReconnectTimer = null;
    if (!btDevice || userDisconnectedBt || btDevice.gatt?.connected) return;
    void reconnectBluetoothDeviceInternal(true);
  }, delay);
}

function bindWakeListeners() {
  if (btWakeListenersBound || typeof window === 'undefined') return;
  btWakeListenersBound = true;
  const triggerWakeReconnect = () => {
    if (!btDevice || userDisconnectedBt) return;
    if (btDevice.gatt?.connected && btCharacteristic) return;
    // Reset backoff when owner actively returns to the app/tab
    btReconnectAttempt = 0;
    clearReconnectTimer();
    void reconnectBluetoothDeviceInternal(true);
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') triggerWakeReconnect();
  });
  window.addEventListener('focus', triggerWakeReconnect);
  window.addEventListener('online', triggerWakeReconnect);
}

async function resolveRememberedBtDevice(): Promise<BleDeviceLike | null> {
  if (btDevice) return btDevice;
  if (!canUseGetDevices()) return null;
  try {
    const nav = navigator as unknown as {
      bluetooth: { getDevices: () => Promise<BleDeviceLike[]> };
    };
    const devices = await nav.bluetooth.getDevices();
    if (!devices || devices.length === 0) return null;
    const saved = readLastBtMeta();
    const matched =
      (saved?.id && devices.find((d) => d.id && d.id === saved.id)) ||
      (saved?.name && devices.find((d) => d.name && d.name === saved.name)) ||
      devices[0];
    return matched || null;
  } catch {
    return null;
  }
}

async function tryAutoRestoreBluetoothPrinter(): Promise<void> {
  if (btDevice || userDisconnectedBt || !isWebBluetoothSupported() || !isBluetoothAllowedByPolicy()) {
    return;
  }
  const saved = readLastBtMeta();
  if (!saved) return;
  const device = await resolveRememberedBtDevice();
  if (!device?.gatt) return;
  btDevice = device;
  attachDisconnectListener(device);
  await reconnectBluetoothDeviceInternal(true);
}

async function reconnectBluetoothDeviceInternal(
  silent = false,
  forceResetLink = false
): Promise<boolean> {
  if (btReconnectPromise) return btReconnectPromise;

  const task = async (): Promise<boolean> => {
    if (userDisconnectedBt && silent) return false;
    const target = await resolveRememberedBtDevice();
    if (!target?.gatt) {
      return false;
    }

    btDevice = target;
    attachDisconnectListener(target);
    userDisconnectedBt = false;
    btReconnecting = true;
    btLastError = '';
    notifyListeners();

    try {
      // Tear down a stale/half-open link explicitly so Chrome/Bluefy allocates a clean GATT channel
      if (forceResetLink && target.gatt.connected) {
        try {
          target.gatt.disconnect();
        } catch {
          // ignore
        }
        btLastDisconnectAt = Date.now();
      }

      // Let the printer's BLE radio finish resetting after a disconnect before reconnecting
      const sinceDrop = Date.now() - btLastDisconnectAt;
      if (sinceDrop < BLE_DISCONNECT_SETTLE_MS) {
        await new Promise((resolve) => setTimeout(resolve, BLE_DISCONNECT_SETTLE_MS - sinceDrop));
      }

      let server: BleServerLike | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          server = await target.gatt.connect();
          break;
        } catch (err) {
          lastErr = err;
          if (attempt === 0) {
            await new Promise((resolve) => setTimeout(resolve, 400));
          }
        }
      }
      if (!server) {
        throw lastErr || new Error('Bluetooth GATT reconnect failed.');
      }

      const found = await discoverWritableCharacteristic(server, btServiceUuid, btCharUuid);
      if (!found) {
        throw new Error(
          'Reconnected, but no writable thermal printer characteristic was found.'
        );
      }
      btCharacteristic = found.characteristic;
      btServiceUuid = found.serviceUuid;
      btCharUuid = found.charUuid;
      btInitializedOnce = false;
      btReconnectAttempt = 0;
      btLastError = '';
      clearReconnectTimer();
      saveLastBtMeta(target);
      startHealthTimer();
      return true;
    } catch (err) {
      btCharacteristic = null;
      const msg = formatHardwareError(err, 'Bluetooth').message;
      btLastError = msg;
      if (silent && !userDisconnectedBt) {
        scheduleAutoReconnect();
      }
      return false;
    } finally {
      btReconnecting = false;
      btReconnectPromise = null;
      notifyListeners();
    }
  };

  btReconnectPromise = task();
  return btReconnectPromise;
}

export async function reconnectBluetoothPrinter(): Promise<ActivePrinterState | null> {
  btReconnectAttempt = 0;
  clearReconnectTimer();
  userDisconnectedBt = false;
  const ok = await reconnectBluetoothDeviceInternal(false);
  if (!ok) return null;
  return getActivePrinterState();
}

export async function connectBluetoothPrinter(): Promise<ActivePrinterState> {
  if (!isWebBluetoothSupported()) {
    if (isIosDevice()) {
      throw new Error(
        'Apple disables Web Bluetooth inside Safari and Chrome on iPhone/iPad. For direct Bluetooth printing on iOS, open this link in the free "Bluefy" browser from the App Store — or keep using Safari/Chrome where Bills, KOTs & Register open the iOS Print Sheet (AirPrint / Printer App).'
      );
    }
    throw new Error(
      'Web Bluetooth is not supported in this browser. Open CremaStamp in Chrome/Edge on desktop or Android (or Bluefy on iOS) to pair a Bluetooth thermal printer.'
    );
  }
  if (!isBluetoothAllowedByPolicy()) {
    throw new Error(
      'Bluetooth access is blocked inside this embedded preview frame. Open CremaStamp directly in a new browser tab to pair your Bluetooth thermal printer.'
    );
  }

  const nav = navigator as unknown as {
    bluetooth: {
      requestDevice: (opts: Record<string, unknown>) => Promise<BleDeviceLike>;
    };
  };

  let device: BleDeviceLike;
  try {
    device = await nav.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: COMMON_BLE_SERVICES,
    });
  } catch (err) {
    throw formatHardwareError(err, 'Bluetooth');
  }

  if (!device.gatt) {
    throw new Error('Selected Bluetooth device does not support GATT serial printing.');
  }

  let server: BleServerLike;
  try {
    server = await device.gatt.connect();
  } catch (err) {
    throw formatHardwareError(err, 'Bluetooth');
  }

  const found = await discoverWritableCharacteristic(server);
  if (!found) {
    try {
      if (device !== btDevice) device.gatt.disconnect();
    } catch {
      // ignore
    }
    throw new Error(
      'Connected to device, but no writable thermal printer characteristic was found. Make sure it is a BLE ESC/POS printer (not Bluetooth Classic audio/legacy only).'
    );
  }

  // Only tear down the previous device if switching to a DIFFERENT printer or away from USB
  if (usbDevice?.opened) {
    try {
      await usbDevice.close();
    } catch {
      // ignore
    }
    usbDevice = null;
    usbEndpointNumber = null;
  }
  if (btDevice && btDevice !== device && btDevice.gatt?.connected) {
    try {
      btDevice.gatt.disconnect();
    } catch {
      // ignore
    }
  }

  clearReconnectTimer();
  userDisconnectedBt = false;
  btReconnectAttempt = 0;
  btReconnecting = false;
  btLastError = '';
  btForceWriteWithoutResponse = false;
  btInitializedOnce = false;
  btDevice = device;
  btCharacteristic = found.characteristic;
  btServiceUuid = found.serviceUuid;
  btCharUuid = found.charUuid;
  saveLastBtMeta(device);
  attachDisconnectListener(device);
  bindWakeListeners();
  startHealthTimer();
  notifyListeners();
  return getActivePrinterState();
}

export async function connectUsbPrinter(): Promise<ActivePrinterState> {
  if (!isWebUsbSupported()) {
    throw new Error(
      'WebUSB is not supported in this browser. Open CremaStamp in Chrome/Edge to connect a USB thermal printer.'
    );
  }
  if (!isUsbAllowedByPolicy()) {
    throw new Error(
      'USB access is blocked inside this embedded preview frame. Open CremaStamp directly in a new Chrome/Edge tab to connect your USB thermal printer, or use No Printer (58mm PDF Print) mode here.'
    );
  }

  const nav = navigator as unknown as {
    usb: {
      requestDevice: (opts: Record<string, unknown>) => Promise<UsbDeviceLike>;
    };
  };

  let device: UsbDeviceLike;
  try {
    device = await nav.usb.requestDevice({ filters: [] });
  } catch (err) {
    throw formatHardwareError(err, 'USB');
  }

  await device.open();
  if (!device.configuration) {
    await device.selectConfiguration(1);
  }

  const iface =
    device.configuration?.interfaces.find((i) =>
      i.alternate.endpoints.some((e) => e.direction === 'out')
    ) || device.configuration?.interfaces[0];

  if (!iface) {
    await device.close();
    throw new Error('No writable USB printer interface found.');
  }

  await device.claimInterface(iface.interfaceNumber);
  const outEp = iface.alternate.endpoints.find((e) => e.direction === 'out');
  if (!outEp) {
    await device.close();
    throw new Error('No OUT endpoint found on the selected USB device.');
  }

  await disconnectPrinter();
  usbDevice = device;
  usbEndpointNumber = outEp.endpointNumber;
  notifyListeners();
  return getActivePrinterState();
}

export async function disconnectPrinter(): Promise<void> {
  userDisconnectedBt = true;
  clearReconnectTimer();
  stopHealthTimer();
  btReconnectAttempt = 0;
  btReconnecting = false;
  btLastError = '';
  btForceWriteWithoutResponse = false;
  btInitializedOnce = false;
  btServiceUuid = '';
  btCharUuid = '';

  if (btDevice?.gatt?.connected) {
    try {
      btDevice.gatt.disconnect();
    } catch {
      // ignore disconnect errors
    }
  }
  btDevice = null;
  btCharacteristic = null;
  clearLastBtMeta();

  if (usbDevice?.opened) {
    try {
      await usbDevice.close();
    } catch {
      // ignore close errors
    }
  }
  usbDevice = null;
  usbEndpointNumber = null;
  notifyListeners();
}

function toAsciiReceiptText(input: string): string {
  return String(input || '')
    .replace(/₹/g, 'Rs.')
    .replace(/×/g, 'x')
    .replace(/·/g, '|')
    .replace(/[–—]/g, '-')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/[^\x20-\x7E]/g, '');
}

function formatPrinterCurrency(amount: number, symbol = '₹'): string {
  const safeSym = symbol === '₹' ? 'Rs.' : toAsciiReceiptText(symbol).trim() || 'Rs.';
  const num = Number.isFinite(amount) ? amount : 0;
  const formatted = Number.isInteger(num) ? String(num) : num.toFixed(2);
  return `${safeSym}${formatted}`;
}

function wrapText32(text: string, width = 32): string[] {
  const clean = toAsciiReceiptText(text).trim();
  if (!clean) return [];
  const words = clean.split(/\s+/);
  const out: string[] = [];
  let line = '';
  for (const word of words) {
    if (!line) {
      if (word.length <= width) {
        line = word;
      } else {
        for (let i = 0; i < word.length; i += width) {
          out.push(word.slice(i, i + width));
        }
      }
    } else if (line.length + 1 + word.length <= width) {
      line += ` ${word}`;
    } else {
      out.push(line);
      if (word.length <= width) {
        line = word;
      } else {
        for (let i = 0; i < word.length; i += width) {
          out.push(word.slice(i, i + width));
        }
        line = '';
      }
    }
  }
  if (line) out.push(line);
  return out;
}

function formatRow32(left: string, right: string): string {
  const r = toAsciiReceiptText(right);
  const maxLeft = Math.max(4, 32 - r.length - 1);
  const l = toAsciiReceiptText(left).slice(0, maxLeft);
  const gap = Math.max(1, 32 - l.length - r.length);
  return `${l}${' '.repeat(gap)}${r}`;
}

function center32(text: string): string {
  const clean = toAsciiReceiptText(text).slice(0, 32);
  const pad = Math.max(0, Math.floor((32 - clean.length) / 2));
  return `${' '.repeat(pad)}${clean}`;
}

function buildEscPosBody(lines: string[]): Uint8Array {
  const encoder = new TextEncoder();
  // Raw ASCII receipt body + 4 blank tear-off lines.
  // We deliberately DO NOT embed GS V cutter bytes or repeated ESC @ resets here —
  // sendBytesToConnectedPrinter adds ESC @ only once per BLE connection and GS V only on USB!
  return encoder.encode(`${lines.map((l) => toAsciiReceiptText(l)).join('\n')}\n\n\n\n`);
}

function buildEscPosPacket(lines: string[]): Uint8Array {
  return buildEscPosBody(lines);
}

function encodeEscPosKot(order: Order, cafe: Cafe): Uint8Array {
  const lines: string[] = [
    '================================',
    center32(cafe.name.toUpperCase()),
    center32('KITCHEN ORDER TICKET'),
    '--------------------------------',
    `KOT: ${order.kotNumber || order.orderNumber}`,
    `Order: ${order.orderNumber}`,
    `Time: ${formatDateTime(order.createdAt)}`,
    `Type: ${order.orderType.replace('_', ' ').toUpperCase()}${order.tableNumber ? ` | T${order.tableNumber}` : ''}`,
    `Guest: ${order.customerUsername ? `@${order.customerUsername}` : order.customerName}`,
    '--------------------------------',
  ];

  for (const item of order.items) {
    const portion = item.portion ? ` (${item.portion.toUpperCase()})` : '';
    lines.push(...wrapText32(`${item.quantity}x ${item.name}${portion}`));
    if (item.selectedCustomisations?.length) {
      lines.push(
        ...wrapText32(`  ${item.selectedCustomisations.map((c) => c.optionLabel).join(', ')}`)
      );
    }
    if (item.specialInstructions) {
      lines.push(...wrapText32(`  Note: ${item.specialInstructions}`));
    }
  }

  if (order.specialInstructions) {
    lines.push('--------------------------------');
    lines.push(...wrapText32(`Order Note: ${order.specialInstructions}`));
  }
  lines.push('================================');

  return buildEscPosPacket(lines);
}

function encodeEscPosBill(order: Order, cafe: Cafe, settings?: CafeSettings): Uint8Array {
  const sym = settings?.currencySymbol || '₹';
  const lines: string[] = [
    '================================',
    center32(cafe.name.toUpperCase()),
  ];

  if (cafe.address) {
    for (const addr of wrapText32(cafe.address)) {
      lines.push(center32(addr));
    }
  }
  if (cafe.phone) {
    lines.push(center32(`Ph: ${cafe.phone}`));
  }
  if (settings?.gstEnabled && settings.gstNumber) {
    lines.push(center32(`GSTIN: ${settings.gstNumber}`));
  }

  lines.push(center32('TAX INVOICE / BILL'));
  lines.push('--------------------------------');
  lines.push(`Bill: ${order.orderNumber}`);
  lines.push(`Date: ${formatDateTime(order.createdAt)}`);
  lines.push(
    `Type: ${order.orderType.replace('_', ' ').toUpperCase()}${order.tableNumber ? ` | T${order.tableNumber}` : ''}`
  );
  const guestLabel = order.customerUsername
    ? `${order.customerName} (@${order.customerUsername})`
    : order.customerName;
  lines.push(...wrapText32(`Guest: ${guestLabel}`));
  lines.push('--------------------------------');
  lines.push(formatRow32('ITEM x QTY', 'AMT'));
  lines.push('--------------------------------');

  for (const item of order.items) {
    const portion = item.portion ? ` (${item.portion.toUpperCase()})` : '';
    const amountStr = formatPrinterCurrency(item.lineTotal, sym);
    const label = `${item.name}${portion} x${item.quantity}`;
    const maxFirst = Math.max(8, 32 - amountStr.length - 1);
    if (toAsciiReceiptText(label).length <= maxFirst) {
      lines.push(formatRow32(label, amountStr));
    } else {
      const wrapped = wrapText32(label, 32);
      lines.push(...wrapped.slice(0, -1));
      lines.push(formatRow32(wrapped[wrapped.length - 1], amountStr));
    }
    if (item.selectedCustomisations?.length) {
      lines.push(
        ...wrapText32(`  ${item.selectedCustomisations.map((c) => c.optionLabel).join(', ')}`)
      );
    }
  }

  lines.push('--------------------------------');
  lines.push(formatRow32('Subtotal', formatPrinterCurrency(order.subtotal, sym)));
  if (order.discountAmount > 0) {
    lines.push(
      formatRow32(
        `Discount${order.discountCode ? ` (${order.discountCode})` : ''}`,
        `-${formatPrinterCurrency(order.discountAmount, sym)}`
      )
    );
  }
  if (order.taxAmount > 0) {
    lines.push(
      formatRow32(
        settings?.gstEnabled ? `GST (${settings.taxPercent}%)` : 'Taxes',
        formatPrinterCurrency(order.taxAmount, sym)
      )
    );
  }
  if (order.serviceChargeAmount > 0) {
    lines.push(formatRow32('Service Charge', formatPrinterCurrency(order.serviceChargeAmount, sym)));
  }
  if (order.deliveryFee > 0) {
    lines.push(formatRow32('Delivery Fee', formatPrinterCurrency(order.deliveryFee, sym)));
  }
  lines.push('================================');
  lines.push(formatRow32('TOTAL', formatPrinterCurrency(order.total, sym)));
  lines.push('================================');
  lines.push(
    formatRow32('Payment', `${order.paymentMethod.toUpperCase()} (${order.paymentStatus.toUpperCase()})`)
  );
  if (order.status === 'Cancelled') {
    lines.push(center32('*** CANCELLED ORDER ***'));
  }
  lines.push('--------------------------------');
  lines.push(center32('Thank you for visiting!'));
  lines.push(center32('Powered by CremaStamp'));

  return buildEscPosPacket(lines);
}

function encodeEscPosRegister(
  orders: Order[],
  cafe: Cafe,
  settings?: CafeSettings,
  filterLabel = 'All'
): Uint8Array {
  const sym = settings?.currencySymbol || '₹';
  const validOrders = orders.filter((o) => o.status !== 'Cancelled');
  const cancelledOrders = orders.filter((o) => o.status === 'Cancelled');
  const completedOrders = orders.filter((o) => o.status === 'Completed');
  const activeOrders = validOrders.filter((o) => o.status !== 'Completed');

  const grossSales = validOrders.reduce((s, o) => s + (o.total || 0), 0);
  const paidRevenue = validOrders
    .filter((o) => o.paymentStatus === 'paid')
    .reduce((s, o) => s + (o.total || 0), 0);
  const pendingRevenue = validOrders
    .filter((o) => o.paymentStatus !== 'paid')
    .reduce((s, o) => s + (o.total || 0), 0);
  const totalTax = validOrders.reduce((s, o) => s + (o.taxAmount || 0), 0);
  const totalDiscount = validOrders.reduce((s, o) => s + (o.discountAmount || 0), 0);

  const byMode = validOrders.reduce<Record<string, number>>((acc, o) => {
    const key = (o.paymentMethod || 'cash').toUpperCase();
    acc[key] = (acc[key] || 0) + (o.total || 0);
    return acc;
  }, {});

  const lines: string[] = [
    '================================',
    center32(cafe.name.toUpperCase()),
    center32('BUSINESS REGISTER REPORT'),
    '--------------------------------',
    `Printed: ${formatDateTime(new Date().toISOString())}`,
    `Filter: ${filterLabel}`,
    '--------------------------------',
    formatRow32('Total Orders', String(orders.length)),
    formatRow32('Active Orders', String(activeOrders.length)),
    formatRow32('Completed Orders', String(completedOrders.length)),
    formatRow32('Cancelled Orders', String(cancelledOrders.length)),
    '--------------------------------',
    formatRow32('GROSS SALES', formatPrinterCurrency(grossSales, sym)),
    formatRow32('Paid Collected', formatPrinterCurrency(paidRevenue, sym)),
    formatRow32('Pending Dues', formatPrinterCurrency(pendingRevenue, sym)),
  ];

  if (totalDiscount > 0) {
    lines.push(formatRow32('Discounts', formatPrinterCurrency(totalDiscount, sym)));
  }
  if (totalTax > 0) {
    lines.push(formatRow32('GST / Taxes', formatPrinterCurrency(totalTax, sym)));
  }

  lines.push('--------------------------------');
  lines.push('PAYMENT BREAKDOWN');
  for (const [mode, amount] of Object.entries(byMode)) {
    lines.push(formatRow32(mode, formatPrinterCurrency(amount, sym)));
  }

  const listed = orders.slice(0, 60);
  lines.push('--------------------------------');
  lines.push(
    `ORDERS (${listed.length}${orders.length > 60 ? ` of ${orders.length}` : ''})`
  );
  lines.push('--------------------------------');
  for (const ord of listed) {
    lines.push(
      formatRow32(
        `${ord.orderNumber} ${ord.status.slice(0, 4).toUpperCase()}`,
        formatPrinterCurrency(ord.total, sym)
      )
    );
    lines.push(
      `${ord.paymentMethod.toUpperCase()}/${ord.paymentStatus.toUpperCase()}${ord.tableNumber ? ` | T${ord.tableNumber}` : ''} | ${toAsciiReceiptText(ord.customerName).slice(0, 14)}`
    );
  }

  lines.push('================================');
  lines.push(center32('Powered by CremaStamp'));

  return buildEscPosPacket(lines);
}

function escapeHtml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildKotHtmlFragment(order: Order, cafe: Cafe): string {
  const rows = order.items
    .map((item) => {
      const portion = item.portion ? ` (${item.portion.toUpperCase()})` : '';
      const mods = item.selectedCustomisations?.length
        ? `<div class="sub">${escapeHtml(item.selectedCustomisations.map((c) => c.optionLabel).join(', '))}</div>`
        : '';
      const note = item.specialInstructions
        ? `<div class="sub">Note: ${escapeHtml(item.specialInstructions)}</div>`
        : '';
      return `<div class="item"><div><strong>${item.quantity}x</strong> ${escapeHtml(item.name)}${escapeHtml(portion)}</div>${mods}${note}</div>`;
    })
    .join('');

  return `
    <section class="ticket">
      <div class="center bold title">${escapeHtml(cafe.name.toUpperCase())}</div>
      <div class="center bold">KITCHEN ORDER TICKET</div>
      <div class="hr"></div>
      <div class="bold">KOT: ${escapeHtml(order.kotNumber || order.orderNumber)}</div>
      <div>Order: ${escapeHtml(order.orderNumber)}</div>
      <div>Time: ${escapeHtml(formatDateTime(order.createdAt))}</div>
      <div>Type: ${escapeHtml(order.orderType.replace('_', ' ').toUpperCase())}${order.tableNumber ? ` | T${escapeHtml(order.tableNumber)}` : ''}</div>
      <div>Guest: ${escapeHtml(order.customerUsername ? `@${order.customerUsername}` : order.customerName)}</div>
      <div class="hr"></div>
      ${rows}
      ${order.specialInstructions ? `<div class="hr"></div><div class="bold">Note: ${escapeHtml(order.specialInstructions)}</div>` : ''}
      <div class="hr"></div>
    </section>`;
}

function buildBillHtmlFragment(order: Order, cafe: Cafe, settings?: CafeSettings): string {
  const sym = settings?.currencySymbol || '₹';
  const rows = order.items
    .map((item) => {
      const portion = item.portion ? ` (${item.portion.toUpperCase()})` : '';
      const mods = item.selectedCustomisations?.length
        ? `<div class="sub">${escapeHtml(item.selectedCustomisations.map((c) => c.optionLabel).join(', '))}</div>`
        : '';
      return `<div class="row-wrap"><div class="row"><span>${escapeHtml(item.name)}${escapeHtml(portion)} x${item.quantity}</span><span>${escapeHtml(formatPrinterCurrency(item.lineTotal, sym))}</span></div>${mods}</div>`;
    })
    .join('');

  return `
    <section class="ticket">
      <div class="center bold title">${escapeHtml(cafe.name.toUpperCase())}</div>
      ${cafe.address ? `<div class="center sub">${escapeHtml(cafe.address)}</div>` : ''}
      ${cafe.phone ? `<div class="center sub">Ph: ${escapeHtml(cafe.phone)}</div>` : ''}
      ${settings?.gstEnabled && settings.gstNumber ? `<div class="center sub">GSTIN: ${escapeHtml(settings.gstNumber)}</div>` : ''}
      <div class="center bold">TAX INVOICE / BILL</div>
      <div class="hr"></div>
      <div class="bold">Bill: ${escapeHtml(order.orderNumber)}</div>
      <div>Date: ${escapeHtml(formatDateTime(order.createdAt))}</div>
      <div>Type: ${escapeHtml(order.orderType.replace('_', ' ').toUpperCase())}${order.tableNumber ? ` | T${escapeHtml(order.tableNumber)}` : ''}</div>
      <div>Guest: ${escapeHtml(order.customerName)}${order.customerUsername ? ` (@${escapeHtml(order.customerUsername)})` : ''}</div>
      <div class="hr"></div>
      <div class="row bold"><span>ITEM x QTY</span><span>AMT</span></div>
      <div class="hr-thin"></div>
      ${rows}
      <div class="hr"></div>
      <div class="row"><span>Subtotal</span><span>${escapeHtml(formatPrinterCurrency(order.subtotal, sym))}</span></div>
      ${order.discountAmount > 0 ? `<div class="row"><span>Discount${order.discountCode ? ` (${escapeHtml(order.discountCode)})` : ''}</span><span>-${escapeHtml(formatPrinterCurrency(order.discountAmount, sym))}</span></div>` : ''}
      ${order.taxAmount > 0 ? `<div class="row"><span>${settings?.gstEnabled ? `GST (${settings.taxPercent}%)` : 'Taxes'}</span><span>${escapeHtml(formatPrinterCurrency(order.taxAmount, sym))}</span></div>` : ''}
      ${order.serviceChargeAmount > 0 ? `<div class="row"><span>Service Charge</span><span>${escapeHtml(formatPrinterCurrency(order.serviceChargeAmount, sym))}</span></div>` : ''}
      ${order.deliveryFee > 0 ? `<div class="row"><span>Delivery Fee</span><span>${escapeHtml(formatPrinterCurrency(order.deliveryFee, sym))}</span></div>` : ''}
      <div class="hr"></div>
      <div class="row bold total"><span>TOTAL</span><span>${escapeHtml(formatPrinterCurrency(order.total, sym))}</span></div>
      <div class="hr"></div>
      <div class="row"><span>Payment</span><span>${escapeHtml(order.paymentMethod.toUpperCase())} (${escapeHtml(order.paymentStatus.toUpperCase())})</span></div>
      ${order.status === 'Cancelled' ? '<div class="center bold">*** CANCELLED ORDER ***</div>' : ''}
      <div class="center sub mt">Thank you for visiting!</div>
      <div class="center sub">Powered by CremaStamp</div>
    </section>`;
}

function buildRegisterHtmlFragment(
  orders: Order[],
  cafe: Cafe,
  settings?: CafeSettings,
  filterLabel = 'All'
): string {
  const sym = settings?.currencySymbol || '₹';
  const validOrders = orders.filter((o) => o.status !== 'Cancelled');
  const cancelledOrders = orders.filter((o) => o.status === 'Cancelled');
  const completedOrders = orders.filter((o) => o.status === 'Completed');
  const activeOrders = validOrders.filter((o) => o.status !== 'Completed');

  const grossSales = validOrders.reduce((s, o) => s + (o.total || 0), 0);
  const paidRevenue = validOrders
    .filter((o) => o.paymentStatus === 'paid')
    .reduce((s, o) => s + (o.total || 0), 0);
  const pendingRevenue = validOrders
    .filter((o) => o.paymentStatus !== 'paid')
    .reduce((s, o) => s + (o.total || 0), 0);
  const totalTax = validOrders.reduce((s, o) => s + (o.taxAmount || 0), 0);
  const totalDiscount = validOrders.reduce((s, o) => s + (o.discountAmount || 0), 0);

  const byMode = validOrders.reduce<Record<string, number>>((acc, o) => {
    const key = (o.paymentMethod || 'cash').toUpperCase();
    acc[key] = (acc[key] || 0) + (o.total || 0);
    return acc;
  }, {});

  const listed = orders.slice(0, 80);

  return `
    <section class="ticket">
      <div class="center bold title">${escapeHtml(cafe.name.toUpperCase())}</div>
      <div class="center bold">BUSINESS REGISTER REPORT</div>
      <div class="center sub">Printed: ${escapeHtml(formatDateTime(new Date().toISOString()))}</div>
      <div class="center sub">Filter: ${escapeHtml(filterLabel)}</div>
      <div class="hr"></div>
      <div class="row"><span>Total Orders</span><span>${orders.length}</span></div>
      <div class="row"><span>Active Orders</span><span>${activeOrders.length}</span></div>
      <div class="row"><span>Completed Orders</span><span>${completedOrders.length}</span></div>
      <div class="row"><span>Cancelled Orders</span><span>${cancelledOrders.length}</span></div>
      <div class="hr"></div>
      <div class="row bold"><span>GROSS SALES</span><span>${escapeHtml(formatPrinterCurrency(grossSales, sym))}</span></div>
      <div class="row"><span>Paid Collected</span><span>${escapeHtml(formatPrinterCurrency(paidRevenue, sym))}</span></div>
      <div class="row"><span>Pending Dues</span><span>${escapeHtml(formatPrinterCurrency(pendingRevenue, sym))}</span></div>
      ${totalDiscount > 0 ? `<div class="row"><span>Discounts</span><span>${escapeHtml(formatPrinterCurrency(totalDiscount, sym))}</span></div>` : ''}
      ${totalTax > 0 ? `<div class="row"><span>GST / Taxes</span><span>${escapeHtml(formatPrinterCurrency(totalTax, sym))}</span></div>` : ''}
      <div class="hr"></div>
      <div class="bold">PAYMENT BREAKDOWN</div>
      ${Object.entries(byMode)
        .map(
          ([mode, amount]) =>
            `<div class="row"><span>${escapeHtml(mode)}</span><span>${escapeHtml(formatPrinterCurrency(amount, sym))}</span></div>`
        )
        .join('')}
      <div class="hr"></div>
      <div class="bold">ORDERS (${listed.length}${orders.length > 80 ? ` of ${orders.length}` : ''})</div>
      <div class="hr-thin"></div>
      ${listed
        .map(
          (ord) => `
          <div class="row-wrap">
            <div class="row"><span>${escapeHtml(ord.orderNumber)} ${escapeHtml(ord.status.slice(0, 4).toUpperCase())}</span><span>${escapeHtml(formatPrinterCurrency(ord.total, sym))}</span></div>
            <div class="sub">${escapeHtml(ord.paymentMethod.toUpperCase())}/${escapeHtml(ord.paymentStatus.toUpperCase())}${ord.tableNumber ? ` | T${escapeHtml(ord.tableNumber)}` : ''} | ${escapeHtml(ord.customerName)}</div>
          </div>`
        )
        .join('')}
      <div class="hr"></div>
      <div class="center sub">Powered by CremaStamp</div>
    </section>`;
}

/**
 * Triggers the native iOS AirPrint / Print Sheet (and desktop print dialog) using a clean
 * hidden iframe so it works inside Safari/Chrome on iPhone & iPad without window.open().
 */
function printThermalHtmlSheet(title: string, htmlSections: string): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const existing = document.getElementById('cremastamp-thermal-print-frame');
    if (existing) existing.remove();

    const iframe = document.createElement('iframe');
    iframe.id = 'cremastamp-thermal-print-frame';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '1px';
    iframe.style.height = '1px';
    iframe.style.border = '0';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!doc) {
      iframe.remove();
      return false;
    }

    const fullHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    @page { size: 58mm auto; margin: 0; }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      background: #fff;
      color: #000;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      line-height: 1.35;
      width: 58mm;
    }
    .ticket {
      width: 54mm;
      margin: 0 auto;
      padding: 3mm 1mm 6mm;
      page-break-after: always;
      break-after: page;
    }
    .ticket:last-child {
      page-break-after: auto;
      break-after: auto;
    }
    .ticket-continuous {
      page-break-after: auto;
      break-after: auto;
      padding-bottom: 2mm;
    }
    .tear-line {
      border-top: 1.5px dashed #000;
      margin: 4mm 1mm;
    }
    .center { text-align: center; }
    .bold { font-weight: 700; }
    .title { font-size: 13px; margin-bottom: 1mm; }
    .total { font-size: 13px; }
    .sub { font-size: 9.5px; color: #222; }
    .mt { margin-top: 2mm; }
    .hr { border-top: 1px dashed #000; margin: 2mm 0; }
    .hr-thin { border-top: 1px dotted #444; margin: 1.2mm 0; }
    .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 2mm; }
    .row-wrap { margin-bottom: 1.2mm; }
    .item { margin-bottom: 1.2mm; }
  </style>
</head>
<body>${htmlSections}</body>
</html>`;

    doc.open();
    doc.write(fullHtml);
    doc.close();

    window.setTimeout(() => {
      try {
        iframe.contentWindow?.focus();
        iframe.contentWindow?.print();
      } catch {
        // ignore print sheet abort errors
      }
      window.setTimeout(() => {
        iframe.remove();
      }, 60_000);
    }, 120);

    return true;
  } catch {
    return false;
  }
}

async function writeBleBytesWithFlowControl(
  char: BleCharacteristicLike,
  slice: Uint8Array<ArrayBuffer>
): Promise<'with-response' | 'no-response'> {
  const canWithResp = Boolean(char.properties?.write);
  const canNoResp = Boolean(
    char.properties?.writeWithoutResponse && char.writeValueWithoutResponse
  );

  // ALWAYS prefer flow-controlled write-with-response (hardware ACK per 20-byte chunk)
  // so cheap 58mm printers never overflow their RX buffer on the 2nd bill!
  if (!btForceWriteWithoutResponse && canWithResp) {
    if (typeof char.writeValueWithResponse === 'function') {
      await char.writeValueWithResponse(slice);
    } else {
      await char.writeValue(slice);
    }
    return 'with-response';
  }
  if (canNoResp && char.writeValueWithoutResponse) {
    await char.writeValueWithoutResponse(slice);
    return 'no-response';
  }
  await char.writeValue(slice);
  return 'with-response';
}

async function writeSingleBleChunk(
  slice: Uint8Array<ArrayBuffer>,
  allowReconnect = true
): Promise<'with-response' | 'no-response' | null> {
  try {
    if (!btCharacteristic || !btDevice?.gatt?.connected) {
      throw new Error('GATT disconnected');
    }
    return await writeBleBytesWithFlowControl(btCharacteristic, slice);
  } catch (err) {
    const errName = (err as { name?: string })?.name || '';
    const errMsg = err instanceof Error ? err.message.toLowerCase() : '';
    // Only fall back to writeWithoutResponse if the printer genuinely rejects writeWithResponse
    if (
      !btForceWriteWithoutResponse &&
      btCharacteristic?.properties?.writeWithoutResponse &&
      btCharacteristic.writeValueWithoutResponse &&
      btDevice?.gatt?.connected &&
      (errName === 'NotSupportedError' || errMsg.includes('not supported'))
    ) {
      try {
        btForceWriteWithoutResponse = true;
        await new Promise((resolve) => setTimeout(resolve, 40));
        await btCharacteristic.writeValueWithoutResponse(slice);
        return 'no-response';
      } catch {
        // Fall through to reconnect
      }
    }

    if (!allowReconnect || userDisconnectedBt) return null;

    // Force-reset the GATT channel if Chrome/Bluefy left a stale handle reporting connected=true
    const reconnected = await reconnectBluetoothDeviceInternal(true, true);
    if (!reconnected || !btCharacteristic || !btDevice?.gatt?.connected) return null;
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return await writeBleBytesWithFlowControl(btCharacteristic, slice);
    } catch {
      return null;
    }
  }
}

function buildUsbEscPosBytes(bodyBytes: Uint8Array): Uint8Array {
  const init = new Uint8Array([0x1b, 0x40]); // ESC @ initialize
  const cut = new Uint8Array([0x1d, 0x56, 0x41, 0x03]); // GS V partial cut (USB desktop printers)
  const full = new Uint8Array(init.length + bodyBytes.length + cut.length);
  full.set(init, 0);
  full.set(bodyBytes, init.length);
  full.set(cut, init.length + bodyBytes.length);
  return full;
}

async function streamBodyToBle(bodyBytes: Uint8Array): Promise<boolean> {
  const onIos = isIosDevice();
  const minGap = onIos ? BLE_MIN_INTER_JOB_GAP_IOS_MS : BLE_MIN_INTER_JOB_GAP_MS;
  const elapsed = Date.now() - btLastJobFinishedAt;
  if (btLastJobFinishedAt > 0 && elapsed < minGap) {
    // Let the printer's thermal head finish draining the previous bill before sending Bill #2!
    await new Promise((resolve) => setTimeout(resolve, minGap - elapsed));
  }

  // Send ESC @ init ONLY once per live BLE connection, with an 80ms settle pause
  // (repeated ESC @ resets while a 58mm printer is still busy trigger random disconnects!)
  if (!btInitializedOnce) {
    const initChunk = new Uint8Array([0x1b, 0x40]);
    const initMode = await writeSingleBleChunk(initChunk, true);
    if (!initMode) return false;
    btInitializedOnce = true;
    await new Promise((resolve) => setTimeout(resolve, 80));
  }

  // Universal BLE ATT safe packet size (20 bytes) prevents MTU truncation & RX overflow on ALL 58mm printers
  const chunkSize = 20;
  for (let i = 0; i < bodyBytes.length; i += chunkSize) {
    const slice = new Uint8Array(bodyBytes.slice(i, i + chunkSize));
    const mode = await writeSingleBleChunk(slice, i === 0);
    if (!mode) {
      // If chunk 0 failed due to a stale link, writeSingleBleChunk already tried force-reconnecting.
      return false;
    }
    if (i + chunkSize < bodyBytes.length) {
      const pauseMs =
        mode === 'with-response'
          ? onIos
            ? 15
            : 12
          : onIos
          ? 45
          : 35;
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
    }
  }

  btLastJobFinishedAt = Date.now();
  return true;
}

async function sendBytesToConnectedPrinter(
  bodyBytes: Uint8Array,
  configuredMode: PrinterMode = 'none'
): Promise<'bluetooth' | 'usb' | null> {
  const runJob = async (): Promise<'bluetooth' | 'usb' | null> => {
    const tryBt = async (): Promise<'bluetooth' | null> => {
      // Auto-reconnect silently right before printing if we have a remembered BLE printer!
      if (!userDisconnectedBt && (!btDevice?.gatt?.connected || !btCharacteristic)) {
        const hasCandidate = Boolean(btDevice) || (Boolean(readLastBtMeta()) && canUseGetDevices());
        if (hasCandidate) {
          await reconnectBluetoothDeviceInternal(true);
        }
      }
      if (!(btDevice?.gatt?.connected && btCharacteristic)) return null;

      let ok = await streamBodyToBle(bodyBytes);
      if (!ok && !userDisconnectedBt && btDevice) {
        // One full clean reconnect + complete job retry before ever falling back to PDF!
        const reconnected = await reconnectBluetoothDeviceInternal(true, true);
        if (reconnected) {
          ok = await streamBodyToBle(bodyBytes);
        }
      }
      return ok ? 'bluetooth' : null;
    };

    const tryUsb = async (): Promise<'usb' | null> => {
      if (!(usbDevice?.opened && usbEndpointNumber !== null)) return null;
      await usbDevice.transferOut(usbEndpointNumber, new Uint8Array(buildUsbEscPosBytes(bodyBytes)));
      return 'usb';
    };

    if (configuredMode === 'usb') {
      return (await tryUsb()) || (await tryBt());
    }
    return (await tryBt()) || (await tryUsb());
  };

  // Serialize hardware print jobs so simultaneous taps never corrupt the BLE buffer
  const queued = hardwareWriteQueue.then(runJob, runJob);
  hardwareWriteQueue = queued.then(
    () => undefined,
    () => undefined
  );
  return queued;
}

export async function printKotSmart(
  order: Order,
  cafe: Cafe,
  configuredMode: PrinterMode = 'none'
): Promise<'bluetooth' | 'usb' | 'airprint' | 'pdf'> {
  const bytes = encodeEscPosKot(order, cafe);
  const hw = await sendBytesToConnectedPrinter(bytes, configuredMode);
  if (hw) return hw;

  if (isIosDevice() && printThermalHtmlSheet(`KOT-${order.kotNumber || order.orderNumber}`, buildKotHtmlFragment(order, cafe))) {
    return 'airprint';
  }

  // Fallback: instant 58mm thermal PDF preview/print dialog
  printThermalKot(order, cafe);
  return 'pdf';
}

export async function printBillSmart(
  order: Order,
  cafe: Cafe,
  settings?: CafeSettings
): Promise<'bluetooth' | 'usb' | 'airprint' | 'pdf'> {
  const bytes = encodeEscPosBill(order, cafe, settings);
  const hw = await sendBytesToConnectedPrinter(bytes, settings?.printerMode || 'none');
  if (hw) return hw;

  if (isIosDevice() && printThermalHtmlSheet(`Bill-${order.orderNumber}`, buildBillHtmlFragment(order, cafe, settings))) {
    return 'airprint';
  }

  // Fallback: instant 58mm thermal bill PDF preview/print dialog
  printThermalBill(order, cafe, settings);
  return 'pdf';
}

export async function printBillAndKotSmart(
  order: Order,
  cafe: Cafe,
  settings?: CafeSettings
): Promise<{
  billMethod: 'bluetooth' | 'usb' | 'airprint' | 'pdf';
  kotMethod: 'bluetooth' | 'usb' | 'airprint' | 'pdf';
}> {
  const billBytes = encodeEscPosBill(order, cafe, settings);
  const kotBytes = encodeEscPosKot(order, cafe);

  // On Bluetooth printers, combine Bill + crisp dashed tear line + KOT into ONE single BLE stream!
  // This prevents a second back-to-back reset/burst from overflowing cheap 58mm printer buffers.
  let billEnd = billBytes.length;
  while (billEnd > 0 && billBytes[billEnd - 1] === 0x0a) {
    billEnd -= 1;
  }
  const trimmedBillBytes = billBytes.slice(0, billEnd);
  const dividerBytes = new TextEncoder().encode(
    '\n\n- - - - - - - - - - - - - - - -\n\n\n'
  );
  const combinedBytes = new Uint8Array(
    trimmedBillBytes.length + dividerBytes.length + kotBytes.length
  );
  combinedBytes.set(trimmedBillBytes, 0);
  combinedBytes.set(dividerBytes, trimmedBillBytes.length);
  combinedBytes.set(kotBytes, trimmedBillBytes.length + dividerBytes.length);

  const configuredMode = settings?.printerMode || 'none';
  const hasActiveOrSavedBt =
    Boolean(btDevice) ||
    (configuredMode === 'bluetooth' && Boolean(readLastBtMeta()) && canUseGetDevices());

  if (configuredMode !== 'usb' && hasActiveOrSavedBt) {
    const combinedHw = await sendBytesToConnectedPrinter(combinedBytes, configuredMode);
    if (combinedHw) {
      return { billMethod: combinedHw, kotMethod: combinedHw };
    }
  } else {
    const billHw = await sendBytesToConnectedPrinter(billBytes, configuredMode);
    if (billHw) {
      if (billHw === 'usb') {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      const kotHw = await sendBytesToConnectedPrinter(kotBytes, configuredMode);
      if (kotHw) {
        return { billMethod: billHw, kotMethod: kotHw };
      }
      if (isIosDevice() && printThermalHtmlSheet(`KOT-${order.kotNumber || order.orderNumber}`, buildKotHtmlFragment(order, cafe))) {
        return { billMethod: billHw, kotMethod: 'airprint' };
      }
      printThermalKot(order, cafe);
      return { billMethod: billHw, kotMethod: 'pdf' };
    }
  }

  // On iOS Safari/Chrome without Bluefy BLE, combine Bill + dashed tear line + KOT into ONE print sheet
  // so the second print() call never cancels the first iOS AirPrint dialog!
  const combinedHtml = `${buildBillHtmlFragment(order, cafe, settings).replace(
    'class="ticket"',
    'class="ticket ticket-continuous"'
  )}<div class="tear-line"></div>${buildKotHtmlFragment(order, cafe)}`;
  if (
    isIosDevice() &&
    printThermalHtmlSheet(`Bill-KOT-${order.orderNumber}`, combinedHtml)
  ) {
    return { billMethod: 'airprint', kotMethod: 'airprint' };
  }

  printThermalBill(order, cafe, settings);
  printThermalKot(order, cafe);
  return { billMethod: 'pdf', kotMethod: 'pdf' };
}

export async function printOrderRegisterSmart(
  orders: Order[],
  cafe: Cafe,
  settings?: CafeSettings,
  filterLabel = 'All'
): Promise<'bluetooth' | 'usb' | 'airprint' | 'pdf'> {
  const bytes = encodeEscPosRegister(orders, cafe, settings, filterLabel);
  const hw = await sendBytesToConnectedPrinter(bytes, settings?.printerMode || 'none');
  if (hw) return hw;

  if (
    isIosDevice() &&
    printThermalHtmlSheet(
      `Register-${cafe.id}`,
      buildRegisterHtmlFragment(orders, cafe, settings, filterLabel)
    )
  ) {
    return 'airprint';
  }

  // Fallback: instant 58mm thermal register PDF preview/print dialog
  printThermalRegisterPdf(orders, cafe, settings, filterLabel);
  return 'pdf';
}
