package to.iris.games;

import android.app.Activity;
import android.os.Bundle;
import android.widget.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;

public final class Notices extends Activity {
    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        Ui ui = new Ui(this);
        ListView list = new ListView(this);
        list.setBackgroundColor(Ui.BG);
        ui.safeArea(list,12);
        setContentView(list);
        ArrayList<String> rows = new ArrayList<>();
        try (BufferedReader in = new BufferedReader(new InputStreamReader(
                getAssets().open("THIRD_PARTY.txt"),StandardCharsets.UTF_8))) {
            StringBuilder buffer = new StringBuilder();
            for (String line; (line = in.readLine()) != null;) {
                buffer.append(line).append('\n');
                if (buffer.length() > 900) {
                    rows.add(buffer.toString()); buffer.setLength(0);
                }
            }
            rows.add(buffer.toString());
        } catch (IOException e) { rows.add("Unable to load licenses"); }
        list.setAdapter(new ArrayAdapter<String>(this,android.R.layout.simple_list_item_1,rows));
    }
}
