// Supabase project used by MeetSlots. These values are public by design:
// access is controlled by the database's row-level security rules.
window.MEETSLOTS_CONFIG = {
  supabaseUrl: 'https://lqhyqkhlwlsxoazousif.supabase.co',
  supabaseKey: 'sb_publishable_aCtSRCRnS3-mWzGUCp8syQ_A3GzfslV',
  // Optional TURN relay for people on strict networks, e.g.
  // { urls: ['turn:example.com:3478'], username: '...', credential: '...' }
  turn: null,
};
window.sb = supabase.createClient(window.MEETSLOTS_CONFIG.supabaseUrl, window.MEETSLOTS_CONFIG.supabaseKey);
