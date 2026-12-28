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
  properties: { write?: boolean; writeWithoutResponse?: boolean };
  writeValue: (val: BufferSource) => Promise<void>;
  writeValueWithoutResponse?: (val: BufferSource) => Promise<void>;
}

interface BleDeviceLike {
  name?: string;
  gatt?: {
    connected: boolean;
    connect: () => Promise<{
      getPrimaryServices: () => Promise<{
        getCharacteristics: () => Promise<BleCharacteristicLike[]>;
      }[]>;
    }>;
    disconnect: () => void;
  };
}

let btDevice: BleDeviceLike | null = null;
let btCharacteristic: BleCharacteristicLike | null = null;
let usbDevice: UsbDeviceLike | null = null;
let usbEndpointNumber: number | null = null;

const listeners = new Set<(state: ActivePrinterState) => void>();

function notifyListeners() {
  const snap = getActivePrinterState();
  listeners.forEach((fn) => fn(snap));
}

export function subscribePrinterState(fn: (state: ActivePrinterState) => void): () => void {
  listeners.add(fn);
  fn(getActivePrinterState());
  return () => listeners.delete(fn);
}

export function getActivePrinterState(): ActivePrinterState {
  if (btDevice?.gatt?.connected && btCharacteristic) {
    return {
      connected: true,
      mode: 'bluetooth',
      deviceName: btDevice.name || 'Bluetooth Thermal Printer',
    };
  }
  if (usbDevice?.opened && usbEndpointNumber !== null) {
    return {
      connected: true,
      mode: 'usb',
      deviceName:
        [usbDevice.manufacturerName, usbDevice.productName].filter(Boolean).join(' ') ||
        'USB Thermal Printer',
    };
  }
  return {
    connected: false,
    mode: 'none',
    deviceName: '',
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
      `${channel} access is blocked inside this embedded preview frame. Open CremaStamp directly in a new Chrome/Edge tab to pair your ${channel} thermal printer, or use No Printer (58mm PDF Print) mode here.`
    );
  }
  if ((err as { name?: string })?.name === 'NotFoundError' || lower.includes('cancelled')) {
    return new Error(`No ${channel} printer selected.`);
  }
  return err instanceof Error ? err : new Error(`${channel} connection failed.`);
}

export async function connectBluetoothPrinter(): Promise<ActivePrinterState> {
  if (!isWebBluetoothSupported()) {
    throw new Error(
      'Web Bluetooth is not supported in this browser. Open CremaStamp in Chrome/Edge on desktop or Android to pair a Bluetooth thermal printer.'
    );
  }
  if (!isBluetoothAllowedByPolicy()) {
    throw new Error(
      'Bluetooth access is blocked inside this embedded preview frame. Open CremaStamp directly in a new Chrome/Edge tab to pair your Bluetooth thermal printer, or use No Printer (58mm PDF Print) mode here.'
    );
  }

  const nav = navigator as unknown as {
    bluetooth: {
      requestDevice: (opts: Record<string, unknown>) => Promise<BleDeviceLike>;
    };
  };

  // Common ESC/POS printer BLE service UUIDs
  const commonServices = [
    '000018f0-0000-1000-8000-00805f9b34fb',
    'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
    '49535343-fe7d-4ae5-8fa9-9fafd205e455',
    '0000ff00-0000-1000-8000-00805f9b34fb',
    '0000ffe0-0000-1000-8000-00805f9b34fb',
  ];

  let device: BleDeviceLike;
  try {
    device = await nav.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: commonServices,
    });
  } catch (err) {
    throw formatHardwareError(err, 'Bluetooth');
  }

  if (!device.gatt) {
    throw new Error('Selected Bluetooth device does not support GATT serial printing.');
  }

  const server = await device.gatt.connect();
  const services = await server.getPrimaryServices();
  let writable: BleCharacteristicLike | null = null;

  for (const svc of services) {
    const chars = await svc.getCharacteristics();
    for (const c of chars) {
      if (c.properties?.write || c.properties?.writeWithoutResponse) {
        writable = c;
        break;
      }
    }
    if (writable) break;
  }

  if (!writable) {
    device.gatt.disconnect();
    throw new Error('Connected to device, but no writable printer characteristic was found.');
  }

  await disconnectPrinter();
  btDevice = device;
  btCharacteristic = writable;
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
  if (btDevice?.gatt?.connected) {
    try {
      btDevice.gatt.disconnect();
    } catch {
      // ignore disconnect errors
    }
  }
  btDevice = null;
  btCharacteristic = null;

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

function buildEscPosPacket(lines: string[]): Uint8Array {
  const encoder = new TextEncoder();
  const init = new Uint8Array([0x1b, 0x40]); // ESC @ initialize
  const body = encoder.encode(`${lines.map((l) => toAsciiReceiptText(l)).join('\n')}\n\n\n\n`);
  const cut = new Uint8Array([0x1d, 0x56, 0x41, 0x03]); // GS V partial cut

  const full = new Uint8Array(init.length + body.length + cut.length);
  full.set(init, 0);
  full.set(body, init.length);
  full.set(cut, init.length + body.length);
  return full;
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

async function sendBytesToConnectedPrinter(
  bytes: Uint8Array,
  configuredMode: PrinterMode = 'none'
): Promise<'bluetooth' | 'usb' | null> {
  const tryBt = async (): Promise<'bluetooth' | null> => {
    if (!(btDevice?.gatt?.connected && btCharacteristic)) return null;
    // BLE writes must be chunked (~100 bytes) for universal 2-inch thermal printer compatibility
    const chunkSize = 100;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.slice(i, i + chunkSize);
      if (
        btCharacteristic.properties?.writeWithoutResponse &&
        btCharacteristic.writeValueWithoutResponse
      ) {
        await btCharacteristic.writeValueWithoutResponse(slice);
      } else {
        await btCharacteristic.writeValue(slice);
      }
      if (i + chunkSize < bytes.length && bytes.length > chunkSize) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    return 'bluetooth';
  };

  const tryUsb = async (): Promise<'usb' | null> => {
    if (!(usbDevice?.opened && usbEndpointNumber !== null)) return null;
    await usbDevice.transferOut(usbEndpointNumber, new Uint8Array(bytes));
    return 'usb';
  };

  if (configuredMode === 'usb') {
    return (await tryUsb()) || (await tryBt());
  }
  return (await tryBt()) || (await tryUsb());
}

export async function printKotSmart(
  order: Order,
  cafe: Cafe,
  configuredMode: PrinterMode = 'none'
): Promise<'bluetooth' | 'usb' | 'pdf'> {
  const bytes = encodeEscPosKot(order, cafe);
  const hw = await sendBytesToConnectedPrinter(bytes, configuredMode);
  if (hw) return hw;

  // Fallback: instant 58mm thermal PDF preview/print dialog
  printThermalKot(order, cafe);
  return 'pdf';
}

export async function printBillSmart(
  order: Order,
  cafe: Cafe,
  settings?: CafeSettings
): Promise<'bluetooth' | 'usb' | 'pdf'> {
  const bytes = encodeEscPosBill(order, cafe, settings);
  const hw = await sendBytesToConnectedPrinter(bytes, settings?.printerMode || 'none');
  if (hw) return hw;

  // Fallback: instant 58mm thermal bill PDF preview/print dialog
  printThermalBill(order, cafe, settings);
  return 'pdf';
}

export async function printOrderRegisterSmart(
  orders: Order[],
  cafe: Cafe,
  settings?: CafeSettings,
  filterLabel = 'All'
): Promise<'bluetooth' | 'usb' | 'pdf'> {
  const bytes = encodeEscPosRegister(orders, cafe, settings, filterLabel);
  const hw = await sendBytesToConnectedPrinter(bytes, settings?.printerMode || 'none');
  if (hw) return hw;

  // Fallback: instant 58mm thermal register PDF preview/print dialog
  printThermalRegisterPdf(orders, cafe, settings, filterLabel);
  return 'pdf';
}
