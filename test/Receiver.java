package co.tbrkr.herald;

import java.io.*;
import java.net.*;
import java.nio.file.*;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.*;

// One synthetic screen per JVM. The real receiver handles TLS, authentication,
// card admission, button presses and events. No Android display or player runs.
public final class Receiver {
    private static final AtomicInteger posts = new AtomicInteger();
    private static final AtomicInteger polls = new AtomicInteger();

    static void handle(SSLSocket socket, PureTest.Fake tv) {
        try (socket) {
            socket.setSoTimeout(5000);
            if (!TlsIdentity.handshake(socket, tv.failures)) return;
            BufferedInputStream in = new BufferedInputStream(socket.getInputStream());
            in.mark(128);
            StringBuilder line = new StringBuilder();
            while (line.length() < 127) {
                int ch = in.read();
                if (ch == -1 || ch == '\n') break;
                line.append((char)ch);
            }
            in.reset();
            if (line.toString().startsWith("POST /v1/cards ")) posts.incrementAndGet();
            if (line.toString().startsWith("GET /v1/events?")) polls.incrementAndGet();
            tv.api.handle(in, socket.getOutputStream());
        } catch (IOException ignored) {
            // The plugin cancels in-flight polls when a device is removed.
        }
    }

    public static void main(String[] args) throws Exception {
        var store = KeyStore.getInstance("PKCS12");
        var password = Files.readString(Path.of("store.pass")).toCharArray();
        try (var in = Files.newInputStream(Path.of(args[0]))) { store.load(in, password); }
        var tls = PureTest.fixtureIdentity = new TlsIdentity(store, "test", password);
        PureTest.testRoot = Files.createTempDirectory("screen").toFile();
        var tv = new PureTest.Fake();
        tv.api = new Api(tv, tv.auth, tv.events, tv.settings, (r,p) -> {},
            UUID.randomUUID().toString(), "fixture", "0.9.0", tv.cards, tv.chips, tv.images, tv.requestIds);
        try (var listener = (SSLServerSocket)tls.sslContext().getServerSocketFactory()
                .createServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))) {
            TlsIdentity.configure(listener);
            Thread accept = new Thread(() -> {
                try {
                    while (!listener.isClosed()) {
                        SSLSocket s = (SSLSocket)listener.accept();
                        new Thread(() -> handle(s, tv)).start();
                    }
                } catch (IOException ignored) { }
            });
            accept.setDaemon(true);
            accept.start();
            System.out.println(listener.getLocalPort() + " " + tls.fingerprint().substring(0, 16));
            var input = new BufferedReader(new InputStreamReader(System.in));
            String receipt = null;
            for (String op; (op = input.readLine()) != null;) {
                switch (op) {
                    case "code" -> System.out.println(tv.displayed);
                    case "press" -> {
                        var card = tv.cards.focusOwner();
                        long before = tv.events.latest();
                        boolean sent = card != null && tv.cards.press(card, 2);
                        for (Object row : (List<?>)tv.events.await(before, 0, null).get("events")) {
                            Map<?,?> event = (Map<?,?>)row;
                            if ("card.button".equals(event.get("type"))) receipt = (String)event.get("receipt");
                        }
                        System.out.println(sent);
                    }
                    case "dismiss" -> {
                        var card = tv.cards.focusOwner();
                        if (card != null) tv.cards.press(card, 1);
                        System.out.println("ok");
                    }
                    case "replay" -> System.out.println(tv.cards.confirmButton(receipt));
                    case "marks" -> System.out.println(tv.paintedConfirmations);
                    case "posts" -> System.out.println(posts.get());
                    case "polls" -> System.out.println(polls.get());
                    case "wake" -> {
                        tv.events.add("fixture.wake", Json.fields());
                        System.out.println("ok");
                    }
                    default -> throw new IllegalArgumentException();
                }
            }
        }
    }
}
