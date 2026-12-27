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

    private InputStream open(String path, boolean optional) throws IOException {
        if (folder == null) {
            try {
                return app.getAssets().open("star-catch/" + path);
            } catch (FileNotFoundException e) {
                if (optional) return null;
                throw e;
            }
        }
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
            if (id == null) {
                if (optional) return null;
                throw new IOException("Missing " + path);
            }
        }
        Uri item = DocumentsContract.buildDocumentUriUsingTree(folder, id);
        return app.getContentResolver().openInputStream(item);
    }

    private void copy(String path, long max, boolean optional) throws IOException {
        InputStream in = open(path, optional);
        if (in == null) {
            if (optional) return;
            throw new IOException("Cannot read this game");
        }
        File dest = new File(stage, path);
        dest.getParentFile().mkdirs();
        byte[] bytes = new byte[16384];
        try (InputStream stream = in; FileOutputStream out = new FileOutputStream(dest)) {
            int n;
            while ((n = stream.read(bytes)) != -1) {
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
            copy("game.json", MAX_MANIFEST, false);
            JSONObject limits = request(app, "manifest", "");
            remaining += limits.getLong("total") - MAX_MANIFEST;
            copy("game.wasm", limits.getLong("module"), false);
            JSONObject spec = limits.getJSONObject("spec");
            JSONObject assetSources = spec.optJSONObject("assetSources");
            long packLimit = limits.getLong("pack");
            long imageLimit = limits.getLong("image");
            long eagerPack = Math.min(packLimit, spec.getLong("memoryMiB") << 20);
            JSONArray assets = spec.getJSONArray("assets");
            for (int i = 0; i < assets.length(); i++) {
                String path = assets.getString(i);
                boolean hasExternal = assetSources != null && assetSources.has(path);
                copy(path, path.endsWith(".pak") ? eagerPack : imageLimit, hasExternal);
            }
            JSONArray lazyAssets = spec.optJSONArray("lazyAssets");
            if (lazyAssets != null) {
                for (int i = 0; i < lazyAssets.length(); i++) {
                    String path = lazyAssets.getString(i);
                    boolean hasExternal = assetSources != null && assetSources.has(path);
                    copy(path, path.endsWith(".pak") ? packLimit : imageLimit, hasExternal);
                }
            }
            return request(app, "import", "");
        } finally {
            clear(stage);
        }
    }
}
