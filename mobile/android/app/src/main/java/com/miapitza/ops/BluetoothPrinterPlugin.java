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
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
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
    private static final ExecutorService SEND_QUEUE = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "bt-printer-send");
        t.setDaemon(true);
        return t;
    });
    private static final ScheduledExecutorService WATCHDOG = Executors.newSingleThreadScheduledExecutor(r -> {
        Thread t = new Thread(r, "bt-printer-watchdog");
        t.setDaemon(true);
        return t;
    });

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

    /**
     * Cheap SPP printers often refuse the secure (authenticated) RFCOMM socket Android uses by
     * default. Try secure, then insecure, then the raw RFCOMM channel 1; stop if the watchdog fired.
     */
    private static BluetoothSocket connectWithFallback(
        BluetoothDevice device, AtomicReference<BluetoothSocket> socketRef, AtomicBoolean settled
    ) throws Exception {
        Exception last = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            if (settled.get()) break;
            BluetoothSocket s = null;
            try {
                if (attempt == 0) {
                    s = device.createRfcommSocketToServiceRecord(SPP);
                } else if (attempt == 1) {
                    s = device.createInsecureRfcommSocketToServiceRecord(SPP);
                } else {
                    s = (BluetoothSocket) device.getClass()
                        .getMethod("createRfcommSocket", int.class)
                        .invoke(device, 1);
                }
                socketRef.set(s);
                s.connect();
                return s;
            } catch (SecurityException e) {
                throw e;
            } catch (Exception e) {
                last = e;
                if (s != null) {
                    try {
                        s.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        }
        throw last != null ? last : new IOException("Sin conexion");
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

        // Exactly one of worker / watchdog settles the call. Sends run one at a time on a single thread.
        final AtomicBoolean settled = new AtomicBoolean(false);
        final AtomicReference<BluetoothSocket> socketRef = new AtomicReference<>();

        SEND_QUEUE.execute(() -> {
            // The timeout starts when this job actually begins, not while it waits in the queue.
            final ScheduledFuture<?> watchdog = WATCHDOG.schedule(() -> {
                if (settled.compareAndSet(false, true)) {
                    BluetoothSocket s = socketRef.get();
                    if (s != null) {
                        try {
                            s.close();
                        } catch (Exception ignored) {
                        }
                    }
                    call.reject("Impresora apagada o fuera de alcance", "IO");
                }
            }, TIMEOUT_MS, TimeUnit.MILLISECONDS);

            BluetoothSocket socket = null;
            try {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                    try {
                        a.cancelDiscovery();
                    } catch (Exception ignored) {
                    }
                }
                socket = connectWithFallback(device, socketRef, settled);
                OutputStream out = socket.getOutputStream();
                for (int off = 0; off < data.length; off += CHUNK) {
                    out.write(data, off, Math.min(CHUNK, data.length - off));
                }
                out.flush();
                if (settled.compareAndSet(false, true)) call.resolve();
                Thread.sleep(300); // let the printer drain before closing
            } catch (SecurityException e) {
                if (settled.compareAndSet(false, true)) call.reject("Sin permiso de Bluetooth", "PERMISSION");
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (Exception e) {
                if (settled.compareAndSet(false, true)) {
                    String detail = e.getClass().getSimpleName() + (e.getMessage() == null ? "" : ": " + e.getMessage());
                    call.reject("No se pudo conectar con la impresora (" + detail + ")", "IO");
                }
            } finally {
                watchdog.cancel(false);
                if (socket != null) {
                    try {
                        socket.close();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }
}
