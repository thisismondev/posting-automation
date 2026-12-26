-- Simpan message_id Live Status Card proses publish Meta agar dapat di-edit real-time per platform
ALTER TABLE jobs ADD COLUMN publish_status_message_id INTEGER;
