package sa.ahmed.avalon;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothSocket;
import android.content.Context;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.SocketTimeoutException;
import java.util.Locale;
import java.util.UUID;

public final class OBDConnection {
    private static final UUID SPP_UUID =
            UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");

    public static final class Exchange {
        private final String response;
        private final long elapsedMs;
        private final boolean promptReceived;

        private Exchange(String response, long elapsedMs, boolean promptReceived) {
            this.response = response;
            this.elapsedMs = elapsedMs;
            this.promptReceived = promptReceived;
        }

        public String getResponse() {
            return response;
        }

        public long getElapsedMs() {
            return elapsedMs;
        }

        public boolean getPromptReceived() {
            return promptReceived;
        }
    }

    private final BluetoothAdapter adapter;
    private final BluetoothDevice device;
    private BluetoothSocket socket;
    private InputStream input;
    private OutputStream output;

    public OBDConnection(Context context, BluetoothDevice device) throws IOException {
        BluetoothManager manager = (BluetoothManager)
                context.getApplicationContext().getSystemService(Context.BLUETOOTH_SERVICE);
        if (manager == null || manager.getAdapter() == null) {
            throw new IOException("هذا الهاتف لا يدعم Bluetooth.");
        }
        if (device == null) {
            throw new IOException("اختر محول ELM327 مقترنًا أولًا.");
        }
        this.adapter = manager.getAdapter();
        this.device = device;
    }

    public synchronized void connect() throws IOException {
        if (isConnected()) return;
        if (!adapter.isEnabled()) {
            throw new IOException("Bluetooth متوقف؛ فعّله من إعدادات الهاتف.");
        }

        try {
            adapter.cancelDiscovery();
        } catch (SecurityException error) {
            throw new IOException("يلزم السماح بصلاحية Bluetooth للمسح والاتصال.", error);
        }

        StringBuilder failures = new StringBuilder();
        connectWith("SPP الآمن", () -> device.createRfcommSocketToServiceRecord(SPP_UUID), failures);
        if (socket == null) {
            connectWith(
                    "SPP غير الآمن",
                    () -> device.createInsecureRfcommSocketToServiceRecord(SPP_UUID),
                    failures
            );
        }
        if (socket == null) {
            connectWith("RFCOMM القناة 1", this::createChannelOneSocket, failures);
        }
        if (socket == null) {
            throw new IOException("تعذر فتح اتصال RFCOMM. " + failures);
        }
    }

    private void connectWith(String label, SocketFactory factory, StringBuilder failures) {
        BluetoothSocket candidate = null;
        try {
            candidate = factory.create();
            candidate.connect();
            InputStream candidateInput = candidate.getInputStream();
            OutputStream candidateOutput = candidate.getOutputStream();
            socket = candidate;
            input = candidateInput;
            output = candidateOutput;
        } catch (Exception error) {
            if (candidate != null) {
                try {
                    candidate.close();
                } catch (IOException ignored) {
                    // Preserve the connection failure.
                }
            }
            Throwable cause = error.getCause() != null ? error.getCause() : error;
            if (failures.length() > 0) failures.append(" | ");
            failures.append(label).append(": ")
                    .append(cause.getMessage() != null
                            ? cause.getMessage()
                            : cause.getClass().getSimpleName());
        }
    }

    private BluetoothSocket createChannelOneSocket() throws Exception {
        return (BluetoothSocket) device.getClass()
                .getMethod("createRfcommSocket", int.class)
                .invoke(device, 1);
    }

    public synchronized Exchange send(String command, int timeoutMs)
            throws IOException, InterruptedException {
        if (!isConnected() || input == null || output == null) {
            throw new IOException("اتصال Bluetooth بالمحول غير نشط.");
        }
        if (timeoutMs <= 0) {
            throw new IllegalArgumentException("مهلة الأمر يجب أن تكون أكبر من صفر.");
        }

        String normalized = command.trim().toUpperCase(Locale.US);
        if (normalized.isEmpty()) {
            throw new IllegalArgumentException("أمر ELM فارغ.");
        }

        long startedAt = System.nanoTime();
        long deadline = startedAt + timeoutMs * 1_000_000L;
        StringBuilder response = new StringBuilder();
        output.write((normalized + "\r").getBytes("US-ASCII"));
        output.flush();

        while (System.nanoTime() < deadline) {
            while (input.available() > 0) {
                int value = input.read();
                if (value < 0) {
                    throw new IOException("انقطع اتصال المحول أثناء قراءة الرد.");
                }
                if ((char) value == '>') {
                    return new Exchange(
                            response.toString(),
                            (System.nanoTime() - startedAt) / 1_000_000L,
                            true
                    );
                }
                response.append((char) value);
            }
            Thread.sleep(10);
        }

        String partialResponse = response.toString().trim();
        if (partialResponse.isEmpty()) partialResponse = "بدون رد";
        throw new SocketTimeoutException(
                "انتهت مهلة الأمر " + normalized + ". الرد الجزئي: " + partialResponse
        );
    }

    public synchronized void close() throws IOException {
        BluetoothSocket current = socket;
        socket = null;
        input = null;
        output = null;
        if (current != null) current.close();
    }

    public synchronized boolean isConnected() {
        return socket != null && socket.isConnected();
    }

    private interface SocketFactory {
        BluetoothSocket create() throws Exception;
    }
}
