package com.miapitza.ops;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import java.io.IOException;
import java.io.OutputStream;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/** Sends ESC/POS bytes to a bonded Bluetooth Classic (SPP) printer. Only requestPermission may prompt. */
@CapacitorPlugin(
    name = "BluetoothPrinter",
    permissions = { @Permission(alias = "bluetooth", strings = { Manifest.permission.BLUETOOTH_CONNECT }) }
)
public class BluetoothPrinterPlugin extends Plugin {
    private static final UUID SPP = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final int CHUNK = 512;
    private static final long TIMEOUT_MS = 10000;

    private boolean hasPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        return getContext().checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
    }

    private BluetoothAdapter adapter() {
        BluetoothManager m = (BluetoothManager) getContext().getSystemService(Context.BLUETOOTH_SERVICE);
        return m == null ? null : m.getAdapter();
    }

    private JSObject granted(boolean g) {
        JSObject r = new JSObject();
        r.put("granted", g);
        return r;
    }

    @PluginMethod
    public void checkPermission(PluginCall call) {
        call.resolve(granted(hasPermission()));
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (hasPermission()) {
            call.resolve(granted(true));
            return;
        }
        requestPermissionForAlias("bluetooth", call, "permissionCallback");
    }

    @PermissionCallback
    private void permissionCallback(PluginCall call) {
        call.resolve(granted(hasPermission()));
    }

    @PluginMethod
    public void listBonded(PluginCall call) {
        if (!hasPermission()) {
            call.reject("Sin permiso de Bluetooth", "PERMISSION");
            return;
        }
        BluetoothAdapter a = adapter();
        if (a == null || !a.isEnabled()) {
            call.reject("Bluetooth no disponible", "UNAVAILABLE");
            return;
        }
        try {
            JSArray devices = new JSArray();
            Set<BluetoothDevice> bonded = a.getBondedDevices();
            if (bonded != null) {
                for (BluetoothDevice d : bonded) {
                    JSObject o = new JSObject();
                    String name = d.getName();
                    o.put("name", name == null ? d.getAddress() : name);
                    o.put("address", d.getAddress());
                    devices.put(o);
                }
            }
            JSObject r = new JSObject();
            r.put("devices", devices);
            call.resolve(r);
        } catch (SecurityException e) {
            call.reject("Sin permiso de Bluetooth", "PERMISSION");
        }
    }

    @PluginMethod
    public void send(final PluginCall call) {
        final String address = call.getString("address");
        final String b64 = call.getString("base64");
        if (address == null || b64 == null) {
            call.reject("Datos incompletos", "IO");
            return;
        }
        if (!hasPermission()) {
            call.reject("Sin permiso de Bluetooth", "PERMISSION");
            return;
        }
        final byte[] data;
        try {
            data = Base64.decode(b64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Datos invalidos", "IO");
            return;
        }
        final BluetoothAdapter a = adapter();
        if (a == null || !a.isEnabled()) {
            call.reject("Impresora apagada o fuera de alcance", "UNAVAILABLE");
            return;
        }
        final BluetoothDevice device;
        try {
            BluetoothDevice found = null;
            Set<BluetoothDevice> bonded = a.getBondedDevices();
            if (bonded != null) {
                for (BluetoothDevice d : bonded) {
                    if (address.equalsIgnoreCase(d.getAddress())) {
                        found = d;
                        break;
                    }
                }
            }
            device = found;
        } catch (SecurityException e) {
            call.reject("Sin permiso de Bluetooth", "PERMISSION");
            return;
        }
        if (device == null) {
            call.reject("Vuelve a emparejar la impresora", "UNAVAILABLE");
            return;
        }

        // Exactly one of worker / watchdog settles the call.
        final AtomicBoolean settled = new AtomicBoolean(false);
        final AtomicReference<BluetoothSocket> socketRef = new AtomicReference<>();

        final Thread worker = new Thread(() -> {
            BluetoothSocket socket = null;
            String code = null;
            String msg = null;
            try {
                a.cancelDiscovery();
                socket = device.createRfcommSocketToServiceRecord(SPP);
                socketRef.set(socket);
                socket.connect();
                OutputStream out = socket.getOutputStream();
                for (int off = 0; off < data.length; off += CHUNK) {
                    out.write(data, off, Math.min(CHUNK, data.length - off));
                }
                out.flush();
                Thread.sleep(300);
            } catch (SecurityException e) {
                code = "PERMISSION";
                msg = "Sin permiso de Bluetooth";
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                code = "IO";
                msg = "Impresion interrumpida";
            } catch (IOException e) {
                code = "IO";
                msg = "Impresora apagada o fuera de alcance";
            } finally {
                if (socket != null) {
                    try {
                        socket.close();
                    } catch (IOException ignored) {
                    }
                }
            }
            if (settled.compareAndSet(false, true)) {
                if (code == null) call.resolve();
                else call.reject(msg, code);
            }
        }, "bt-printer-send");
        worker.setDaemon(true);

        Thread watchdog = new Thread(() -> {
            try {
                worker.join(TIMEOUT_MS);
            } catch (InterruptedException ignored) {
            }
            if (worker.isAlive() && settled.compareAndSet(false, true)) {
                BluetoothSocket s = socketRef.get();
                if (s != null) {
                    try {
                        s.close();
                    } catch (IOException ignored) {
                    }
                }
                worker.interrupt();
                call.reject("Impresora apagada o fuera de alcance", "IO");
            }
        }, "bt-printer-watchdog");
        watchdog.setDaemon(true);

        worker.start();
        watchdog.start();
    }
}
