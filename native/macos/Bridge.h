#pragma once
#include <stdint.h>
#include <stdbool.h>

// All returned UTF-8 strings are owned and must be released with iris_string_free.
// Resolve and import can run on a worker. Surface calls are confined to the main thread.
char *iris_request(const char *action, const char *input, const char *library);
void iris_string_free(char *);
void *iris_open(void *view, const char *path, const char *saves, const char *mode,
                const char *font, const char *expected_id, const void *settings, char **error);
char *iris_frame(void *player, const uint8_t input[128], float dt, uint32_t width, uint32_t height, float scale, bool *has_audio, uint32_t *step_flags);
uint32_t iris_busy_ms(const void *player);
void iris_set_paused(const void *player, bool paused);
void iris_cancel(const void *player);
char *iris_redraw(void *player, uint32_t width, uint32_t height, float scale);
char *iris_status(void *player, uint8_t players_mode);
char *iris_chat_messages(void *player);
char *iris_send_chat(void *player, const char *text, const char *name);
void iris_set_voice_state(void *player, bool listen, bool speak_armed);
void iris_send_voice(void *player, const uint8_t *opus, uint32_t len, uint32_t seq, uint32_t ts_ms);
int32_t iris_pop_voice(void *player, uint16_t *peer_id, uint32_t *seq, uint32_t *ts_ms, uint8_t *buf, uint32_t cap);
char *iris_host(void *player, const void *settings, const char *access, uint16_t max_players,
                const char *title, const char *game_link);
char *iris_set_max_players(void *player, uint16_t max_players);
char *iris_kick_peer(void *player, uint16_t peer_id);
char *iris_disconnect(void *player, bool restart_solo);
void iris_deactivate_host_autostart(void *player);
char *iris_autostart_host(const char *saves, const char *installed_ids, const void *settings);
char *iris_parse_invite(const char *input, const char *current_link);
char *iris_close(void *player);

// The audio thread owns its own reference, independent of the window lifetime.
void *iris_audio(void *player);
void iris_mix(void *audio, float *stereo, uint32_t frames);
void iris_audio_free(void *audio);

// Shared voice dynamics (compressor + adaptive noise-floor VAD) from iris-calls.
void *iris_voice_dsp_new(uint32_t sample_rate);
void iris_voice_dsp_process(void *dsp, float *samples, uint32_t len, bool enabled,
                            float *input_rms, float *output_rms, bool *voice_active);
void iris_voice_dsp_reset(void *dsp);
void iris_voice_dsp_free(void *dsp);

// Main-thread only. One owner per application session.
void *iris_settings_open(const char *root, char **error);
char *iris_settings_update(void *settings, const char *command);
bool iris_player_apply_profile(void *player, void *settings);
void iris_settings_close(void *settings);

void *iris_lobby_open(const void *settings);
char *iris_lobby_update(void *lobby, const char *command);
void iris_lobby_close(void *lobby);
char *iris_friends_update(void *settings, const char *command);

void *iris_updater_open(const char *root, const char *app_path);
char *iris_updater_command(void *updater, const char *command, const void *settings, bool playing);
void iris_updater_close(void *updater);
