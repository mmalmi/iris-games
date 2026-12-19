package to.iris.games;

import android.content.Context;
import android.net.wifi.WifiManager;

// Wi-Fi can filter mDNS. Request multicast for the lifetime of a lookup,
// an incoming join, or a host that needs to answer discovery requests.
final class Lan implements AutoCloseable {
    private WifiManager.MulticastLock lock;

    Lan(Context context) {
        try {
            WifiManager wifi = context.getApplicationContext().getSystemService(WifiManager.class);
            if (wifi == null) return;
            WifiManager.MulticastLock multicast = wifi.createMulticastLock("IrisGames:discovery");
            multicast.acquire();
            lock = multicast;
        } catch (RuntimeException unavailable) {
            // Wi-Fi multicast is optional. Other transports can still work.
        }
    }

    @Override public void close() {
        if (lock != null) {
            lock.release();
            lock = null;
        }
    }
}
