// Example pastes: the "Try an example" buttons on the page load them, and v1/parse.test.mjs checks
// that each one is read correctly. They cover the ways teachers actually paste class details.
globalThis.PASTE_SAMPLES = [
  { name: 'Zoom invitation', text: `Rimons IELTS is inviting you to a scheduled Zoom meeting.

Topic: Batch 82 · Writing Task 2
Time: Dec 12, 2026 08:00 PM Dhaka

Join Zoom Meeting
https://us02web.zoom.us/j/81234567890?pwd=AbCdEf123

Meeting ID: 812 3456 7890
Passcode: 482913

---

One tap mobile
+8809612345678,,81234567890#,,,,*482913# Bangladesh
+16465588656,,81234567890#,,,,*482913# US (New York)

Find your local number: https://us02web.zoom.us/u/kbXyZ` },

  { name: 'Recording share', text: `Topic: Speaking Part 2
Date: Dec 6, 2026 08:00 PM Dhaka

Meeting Recording:
https://zoom.us/rec/share/Ab-Cd_ef.123

Access Passcode: x7#Rk2` },

  { name: 'WhatsApp message', text: `📢 Batch 82 – Class 14: Writing Task 2
Tomorrow 8:30pm – 10pm
We will practice opinion essays and timing.
Zoom: https://us02web.zoom.us/j/81234567890
ID: 812 3456 7890
Pass: 482913
Homework: finish the essay from Monday` },

  { name: 'Bullet list (Meet)', text: `Speaking mock test
Saturday at 9
Agenda:
- Part 1 warm-up
- Part 2 cue card practice
- Feedback on fluency
meet.google.com/abc-defg-hij` },

  { name: 'Just a link', text: `https://us06web.zoom.us/j/9876543210?pwd=xyz` },

  { name: 'YouTube recording', text: `Listening Section 3 recording (1.5 hours) https://youtu.be/dQw4w9WgXcQ` },

  { name: 'Messy one-liner', text: `Reading class 12/12/2026 20:00-21:30 BD time zoom.us/j/81234567890 passcode-ab12cd` },

  { name: 'No labels', text: `Writing Task 2
Opinion essays and timing
Sat 12 Dec, 8pm–9:30pm
https://us02web.zoom.us/j/81234567890
812 3456 7890
482913` },

  { name: 'One line, commas', text: `Listening practice, tomorrow 7:30pm, 1 hour, https://zoom.us/j/9876543210, ab12cd` },

  { name: 'No link yet', text: `Writing class tomorrow 8pm, passcode 1234` },
];
