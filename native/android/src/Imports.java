package to.iris.games;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import java.io.*;
import java.nio.charset.StandardCharsets;
import org.json.*;

// The picker grants access only to a folder the player selects. Guest paths
// have already passed the shared manifest policy before we look up any asset.
final class Imports {
    private final Context app;
    private final Uri folder;
    private final File stage;
    private static final long MAX_MANIFEST = 65536L;
    private long remaining = MAX_MANIFEST;
    private int inspected;

    Imports(Context context, Uri folder) {
        app = context;
        this.folder = folder;
        stage = new File(app.getFilesDir(), "Import");
    }

    static JSONObject request(Context app, String op, String value) throws Exception {
        byte[] response;
        try (Lan multicast = "resolve".equals(op) ? new Lan(app) : null) {
            response = Native.request(app.getFilesDir().getAbsolutePath(), op, value);
        }
        JSONObject data = new JSONObject(new String(response, StandardCharsets.UTF_8));
        if (data.has("error")) throw new IOException(data.getString("error"));
        return data;
    }

    private InputStream open(String path) throws IOException {
        if (folder == null) return app.getAssets().open("star-catch/" + path);
        String id = DocumentsContract.getTreeDocumentId(folder);
        String[] cols = {Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID};
        for (String part : path.split("/")) {
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(folder, id);
            id = null;
            try (Cursor rows = app.getContentResolver().query(children, cols, null, null, null)) {
                if (rows != null) while (rows.moveToNext()) {
                    if (++inspected > 8192) throw new IOException("Too many files in this folder");
                    if (part.equals(rows.getString(0))) {
                        if (id != null) throw new IOException("Duplicate game file");
                        id = rows.getString(1);
                    }
                }
            }
            if (id == null) throw new IOException("Missing " + path);
        }
        Uri item = DocumentsContract.buildDocumentUriUsingTree(folder, id);
        return app.getContentResolver().openInputStream(item);
    }

    private void copy(String path, long max) throws IOException {
        File dest = new File(stage, path);
        dest.getParentFile().mkdirs();
        byte[] bytes = new byte[16384];
        try (InputStream in = open(path); FileOutputStream out = new FileOutputStream(dest)) {
            if (in == null) throw new IOException("Cannot read this game");
            int n;
            while ((n = in.read(bytes)) != -1) {
                if (n == 0 || (max -= n) < 0 || (remaining -= n) < 0)
                    throw new IOException("Game file exceeds its limit");
                out.write(bytes, 0, n);
            }
        }
    }
    private static void clear(File file) {
        File[] entries = file.listFiles();
        if (entries != null) for (File child : entries) clear(child);
        file.delete();
    }
    JSONObject install() throws Exception {
        clear(stage);
        try {
            copy("game.json", MAX_MANIFEST);
            JSONObject limits = request(app, "manifest", "");
            remaining += limits.getLong("total") - MAX_MANIFEST;
            copy("game.wasm", limits.getLong("module"));
            JSONObject spec = limits.getJSONObject("spec");
            long packLimit = limits.getLong("pack");
            long imageLimit = limits.getLong("image");
            long eagerPack = Math.min(packLimit, spec.getLong("memoryMiB") << 20);
            JSONArray assets = spec.getJSONArray("assets");
            for (int i = 0; i < assets.length(); i++) {
                String path = assets.getString(i);
                copy(path, path.endsWith(".pak") ? eagerPack : imageLimit);
            }
            JSONArray lazyAssets = spec.optJSONArray("lazyAssets");
            if (lazyAssets != null) {
                for (int i = 0; i < lazyAssets.length(); i++) {
                    String path = lazyAssets.getString(i);
                    copy(path, path.endsWith(".pak") ? packLimit : imageLimit);
                }
            }
            return request(app, "import", "");
        } finally {
            clear(stage);
        }
    }
}
