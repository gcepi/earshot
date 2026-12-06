Earshot records in-person meetings from your Even G2 glasses.

Long press to start or stop. Tap to flag a moment for action. Where your data goes: audio uploads to your own relay (a Cloudflare Worker and R2 bucket), which hands it to Deepgram for transcription. The transcript is saved to your own private GitHub repository, and a Claude routine imports it into your Granola account. Audio is deleted from the relay once the transcript is saved, and any leftover audio expires after 14 days; transcripts stay in GitHub and Granola until you delete them. A private tool, not a public service.
