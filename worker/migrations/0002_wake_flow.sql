-- Simpan message_id pesan status wake-up Render agar dapat langsung diedit saat mesin siap
ALTER TABLE user_sessions ADD COLUMN wake_message_id INTEGER;
