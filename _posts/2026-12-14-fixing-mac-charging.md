---
layout: post
title: "My MacBook Wouldn't Charge (Even After Apple Replaced the Logic Board)"
date: 2026-12-14
tags: [personal, tech]
accent_color: "#93c5fd"
---

<br>

Around March 2026, my 14-inch M1 Max MacBook Pro started randomly refusing to charge. It didn't matter what charger I used, whether it was a AOHI 65W charger (one of the best [if you read my other blog post](https://sull1van.com/a-dozen-chargers-in-the-lab) :), a 100W charger, an official Apple charger, and even charging via MagSafe. I'd have the cable plugged in, and the battery would just sit there dropping percent by percent like nothing was connected. At the same time, the Mac also wouldn't recognize USB devices or charge my phone if I plugged it in.

Back in July, I took it to Apple and they replaced almost the entire computer. New logic board, Touch ID sensor, keyboard, top case, and more, basically keeping only the outer housing. I got it back, restored from Time Machine, and the exact same issue started happening again. Since Apple's diagnostics passed, they told me it wasn't a hardware problem.

So naturally I assumed it *had* to be something in my software, probably something that came along with my Time Machine backup. On December 14, I finally sat down with Codex to track it down once and for all.

<div class="post-toc post-toc--glass">
  <div class="post-toc-title">Table of Contents</div>
  <ul>
    <li><a href="#catching-it-in-the-logs">Catching it in the logs</a></li>
    <li><a href="#checking-my-apps-and-system-settings">Checking my apps and system settings</a></li>
    <li><a href="#ruling-out-macos-and-time-machine">Ruling out macOS and Time Machine</a></li>
    <li><a href="#digging-into-i2c-and-the-logic-board">Digging into I2C and the logic board</a></li>
    <li><a href="#the-loose-screw">The loose screw</a></li>
    <li><a href="#where-things-stand">Where things stand</a></li>
    <li><a href="#references">References</a></li>
  </ul>
</div>

<style>
  .cite-link { color: #0000EE !important; text-decoration: underline !important; }
  .cite-link:visited { color: #551A8B !important; }
  .ref-marker { color: #0000EE !important; text-decoration: underline !important; }
  .ref-marker:visited { color: #551A8B !important; }
  .bloat-table {
    border-collapse: collapse;
    width: auto;
    margin: 0 auto;
    font-family: sans-serif;
    font-size: calc(1em - 1px);
  }
  .bloat-table th, .bloat-table td {
    border: 1px solid var(--table-cell-border);
    text-align: left;
    padding: 6px 10px;
  }
  .bloat-table th {
    background-color: var(--table-head-bg);
  }
</style>

<br>

## Catching it in the logs

Around 5:24 PM on December 14, it happened again. I had a 100W USB-C wall charger plugged straight into the Mac, and the battery was at 33% and slowly draining. I opened Codex and asked it to look at what the Mac was seeing at the port.

Turns out the system's own power readings disagreed with each other. macOS had my 100W, 20V, 5A charger listed under `AdapterDetails`, so the port knew something was plugged in. At the same time, `ExternalConnected` was `No`, `SystemPowerIn` was `0 W`, and the battery was supplying the entire 13.2W load by itself.

Then, at 5:25:18 PM, it just started charging out of nowhere. I hadn't touched the cable or anything. It jumped up to 86.6W and the battery started climbing to 34%, then 36%. *wtf?*

Previously this only happened in the past, and I looked stupid trying to explain it to people. But because Codex caught it live, we were able to look back through the system logs and see what happened. Lo and behold, the Mac had logged **769 errors** coming from Apple's System Management Controller (SMC) firmware:

```text
kernel (RTBuddy) [SMC:ace.cpp:6852] Get Interrupt Mask Fail OneAceInt 0x0
```

Right as *those* errors stopped at 5:25:18 PM, the SMC logged `Elec: Elec Cause 0x200000` 95 times over about 38 seconds, then `0x20000000000`. 

Then, Sixty-seven milliseconds later, `powerd` switched over to AC power.

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Time</th>
      <th>What happened</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>5:21 PM</td><td>Mac rebooted, SMC interrupt mask errors started</td></tr>
    <tr><td>5:24 PM</td><td>100W charger listed in adapter details, <span class="diff-neg">0 W coming in (33% battery)</span></td></tr>
    <tr><td>5:25:18 PM</td><td>769th mask error logged, followed by the last power-selection event</td></tr>
    <tr><td>+67 ms</td><td><span class="diff-pos">macOS switched to AC power</span></td></tr>
    <tr><td>5:27 PM</td><td><span class="diff-pos">Drawing 86.6 W, battery up to 36%</span></td></tr>
  </tbody>
</table>
</div>

So the USB-C port was seeing the charger, and then something was going wrong when the SMC tried to actually select it as a power source.

<br>

## Checking my apps and system settings

My first guess was **AlDente Pro**. I used to run it on this Mac, and I never had any charging issues before using that app. AlDente changes SMC charging settings [<a href="#ref-0" class="cite-link">0</a>], so I figured it might have left something messed up behind.

I had already tried AlDente's Apple Silicon reset steps (keep the charger plugged in, shut down, close the lid for two full minutes, turn it back on) [<a href="#ref-1" class="cite-link">1</a>] plenty of times, and it never did anything. Still, when Codex checked my background services, it found two leftover `launchd` entries for AlDente (`AlDente Pro helper` and `AlDente Pro Setapp helper`). The actual binaries for those apps were already deleted, so these were just leftover entries sitting in a SIP-protected macOS database.

Since normal macOS won't let you edit that file, Codex wrote a quick script to back up the plist into my home folder and remove just those two entries while keeping SIP on. I booted into macOS Recovery, ran the script in Terminal, and restarted. (We had to do this so often that i just ended up disabling SIP)

This didn't fix it. Right after the reboot, the exact same errors came back:`Get Interrupt Mask Fail` errors,  `Elec Cause 0x200000` events,  and `PortControllerSrdyRejectCount` jumping to *249* before it finally started charging.


From there I decided to start clearing out every other utility on my Mac that had anything to do with the SMC.

| First was **Macs Fan Control**. Codex scanned 627 files, kernel extensions, and background services, and `com.crystalidea.macsfancontrol.smcwrite` was the only third-party process with an active SMC connection. I really didn't think it was Macs Fan Control because I've used it for ten years with zero issues, and the SMC errors were starting *before* its helper even launched. Even so, the next time the Mac dropped to 0W, I let Codex quit Macs Fan Control and unload the helper completely. Just as I expected, unloading Macs fan control did nothing.

| Next I went ahead and uninstalled **iStat Menus**, **Sensei**, and leftover **Trim Enabler** files since I didn't use them anymore. I booted into Recovery a second time to clear out their five leftover `launchd` entries too (I hadn't wiseneed up to disable SIP yet). Fifty-three seconds after booting back into macOS, the charging delay happened again with more `Elec Cause` events.

| I also wanted to check **kernel extensions**. I've disabled SIP plenty of times in the past, so I didn't want to just assume the kernel was untouched because SIP is on today. Codex hashed my active `BootKernelCollection.kc` (124,665,856 bytes) against Apple's public macOS 27.2.1 image, and they matched byte for byte. Looks like my kernel was actually the exact same as Apple's stock one. So it couldn't be anything I installed.

(Quick note: We checked **Apple's 80% charge limit** in system settings as well, but this was NOT it. When Apple's system settings stops charging due to the 80% cutoff, it uses a different system event than what we were seeing.)

<br>

## Ruling out macOS and Time Machine

At this point I was running out of software to blame, and then two things pretty much ruled out my Time Machine backup altogether.

First, Codex checked the Mac's 24 MHz hardware clock (`machTimestamp`) across four different boots. On all four boots, the first `Get Interrupt Mask Fail` error showed up about half a second **before macOS even identified the BSD root volume**. On three of those four boots, it even happened milliseconds before `AppleHPMBusController` started. None of my restored apps or login items are even running at that point in startup.

I also had a **macOS 27.3** update sitting there. Codex checked the installer and saw that 27.3 actually included a newer SMC firmware build for my Mac (`7372.41.4` to `7372.61.1`), so I went ahead and installed it. As soon as it finished updating and booted up, port 3 was connected, incoming power was `0 W`, and the Mac had already logged 1,094 mask failures on startup. The SMC firmware updated, while the USB-C controller firmware (`00702100`) and `AppleHPM` driver (`3.4.4`) stayed the exact same.

After that we tried putting the Mac to sleep for 30 seconds to see if waking it up would kick charging back on. It didn't, though checking the ports right after wake turned up something pretty strange. Codex queried all four CD3217 port controllers from two different sides: from macOS (`hpmdiagnose`) and from the SMC (`smcDiagnose` and `AppleSmartBattery`).

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Controller</th>
      <th>macOS reads firmware</th>
      <th>SMC reads firmware</th>
      <th>SMC wake failures</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>USB-C 1</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>0</td></tr>
    <tr><td>USB-C 2</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>0</td></tr>
    <tr><td>USB-C 3 (charger plugged in)</td><td class="diff-pos">00702100</td><td class="diff-neg">00000000 (blank)</td><td class="diff-neg">10</td></tr>
    <tr><td>MagSafe</td><td class="diff-pos">00702100</td><td class="diff-pos">00217000</td><td>10</td></tr>
  </tbody>
</table>
</div>

So macOS could communicate with port 3's controller and read its firmware with no problem, while the SMC was seeing nothing at all for that exact same chip.

The same thing was happening in macOS recovery, so now it was clear this was a hardware-level issue:

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Metric</th>
      <th>macOS Recovery</th>
      <th>Normal macOS</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>USB-C port 3 detected</td><td>Yes</td><td>Yes</td></tr>
    <tr><td>SMC interrupt mask failures</td><td class="diff-neg">317</td><td class="diff-neg">420</td></tr>
    <tr><td>Power-selection events</td><td>37</td><td>3</td></tr>
    <tr><td>Delay before accepting AC</td><td>~75 seconds</td><td>106.4 seconds</td></tr>
    <tr><td>Power once accepted</td><td class="diff-pos">29.1 W</td><td class="diff-pos">64.0 W</td></tr>
  </tbody>
</table>
</div>

Recovery had the exact same delay and the exact same SMC errors. That pretty much exonerated anything I may have installed.

<br>

## New suspect: I2C and the logic board

Since it was happening inside Recovery too, we started looking closer at how the SMC actually communicates with the CD3217 USB-C controllers. Codex went back to a ~13-minute charging outage from earlier that evening (6:34 PM to 6:47 PM) and the numbers lined up almost suspiciously well:

- The SMC logged **4,864** `aceElec` `0x200000` power-selection events.
- `PortControllerSrdyRejectCount` went up by **4,864** (`296` to `5,160`).
- `PortControllerI2cErrCount` on controller 0 went up by 4,904, while the other three controllers only went up by 41, 40, and 39. Subtracting 40 from 4,904 gives **4,864**.
- **95 milliseconds** after that 4,864th event, AC power turned on at 86.6W.

When Codex checked the spacing between those timestamps on the hardware clock, the timing was super consistent too:

```text
Power-source selection retry median : 150.45 ms
Interrupt mask failure median       : 251.01 ms
Combined interval when both happen  : 401.47 ms  (150.45 + 251.01 = 401.46 ms)
```

That's within 10 microseconds. It looked like the SMC's normal 150 ms retry loop was running into a ~250 ms communication timeout over and over until it finally got through.

On the 14-inch 2021 M1 Max (`820-02098` logic board), the CD3217 controllers have two separate communication paths [<a href="#ref-3" class="cite-link">3</a>]. macOS communicates to them through `AppleHPM`, and the SMC has its own shared 1.2V I2C bus (`I2C_SMC_UPC_SDA`, `I2C_SMC_UPC_SCL`, and interrupt line `UPC_SMC_I2C_INT_L`) connected to all four controllers, including MagSafe:

```text
                   SMC
                    |
        I2C_SMC_UPC_SDA / SCL (1.2 V)
                    |
       +--------+---+---+--------+
       |        |       |        |
    CD3217   CD3217  CD3217   CD3217
       |        |       |        |
     USB-C    USB-C   USB-C   MagSafe
```

While I won't pretend to be an expert in electrical engineering, I think I can see what is going on here. This explains how macOS could read port 3's firmware while the SMC couldn't, and how one bad read on that shared bus could break everything for all USB-C ports and magsafe at once. on every USB-C port and MagSafe at once.


<details class="note-card">
  <summary>FOOTNOTE ON HOW OPEN-DRAIN I2C WORKS</summary>
  <div class="note-card-body">
    <div class="note-card-body-inner">
      <p>I had Codex walk me through how an I2C failure actually looks electrically, since I wanted to understand what I'd be looking for on a scope. Both the SMC and the CD3217 sit on the same copper wire (<code>SDA</code> for data, <code>SCL</code> for clock), and each chip has its own internal MOSFET connecting that wire to ground. A 1.5 k&Omega; pull-up resistor (<code>RD190</code> on SDA, <code>RD191</code> on SCL) pulls the wire up to a 1.2V rail (<code>PP1V2_S2</code>) [<a href="#ref-5" class="cite-link">5</a>].</p>
      <p>When both chips leave their MOSFETs open, the resistor charges the line up to 1.2V (a binary 1). When either chip closes its MOSFET, it pulls the wire down to ~0V (a binary 0). Pulling it low is quick, while charging it back up to 1.2V takes a little time because of the RC time constant of the resistor and the wire's capacitance.</p>
      <p>So either one chip misses a clock edge and keeps holding the wire low while the SMC waits for it to go high (a bus deadlock [<a href="#ref-4" class="cite-link">4</a>]), or the rising edge is slightly too slow and the two chips sample the voltage right around their switching thresholds and disagree on whether it's a 0 or a 1.</p>
    </div>
  </div>
</details>

Since I already own a **Rigol DS1054Z** oscilloscope, I started thinking about probing `SDA` and `SCL` myself during a failure. 
I took the bottom cover off my MacBook and took some close-up photos of the logic board. Turns out checking these pins will be a MESS. Here's a photo of my mac's logic board, with the probing pins circled:

<div class="board-photo-grid">
  <figure class="board-photo-item">
    <img src="/assets/images/2026-12-14-fixing-mac-charging/logic-board.jpg" alt="MacBook Pro M1 Max logic board with J5101 probing area circled" />
    <figcaption>The J5101 debug pads circled on the exposed side of the logic board.</figcaption>
  </figure>
  <figure class="board-photo-item">
    <img src="/assets/images/2026-12-14-fixing-mac-charging/j5101-closeup.jpg" alt="Zoomed-in close-up of the J5101 debug pads next to the circular ground ring" />
    <figcaption>Zoomed in on those two rows of eight pads (SDA, SCL, and INT) next to the ground ring.</figcaption>
  </figure>
</div>

The problem is those pads are only **0.35 mm** apart. These are the tiniest connections I've ever seen, and regular handheld Rigol probes would immediately slip and short adjacent pins. On top of that, a normal probe in 1X mode adds 50 pF of capacitance, which adds about 63.5 ns of rise time on a 1.5 k&Omega; pull-up and could change the exact timing behavior we were trying to measure.

<br>

## The loose screw

While I already had the bottom cover off from taking those photos of the board, I noticed one of the big screws near the fans was completely unscrewed and had fallen off. It's one of the ones with a little gold ring (a ground) on the board where the screw goes in.

Around **9:30 PM** on December 14, I screwed it back in and put the bottom cover back on.

When I sent Codex a circled photo of it the next morning, it matched the screw in Apple's official 14-inch MacBook Pro repair manual [<a href="#ref-7" class="cite-link">7</a>]. It's one of the four **T5 logic board mounting screws** (Apple part `923-07039`), specifically the lower-right one in Apple's diagram.

Then I had Codex check the logs from 9:30 PM through the morning.

<div class="table-wrapper">
<table class="bloat-table">
  <thead>
    <tr>
      <th>Measurement</th>
      <th>Before tightening screw</th>
      <th>After 9:30 PM</th>
    </tr>
  </thead>
  <tbody>
    <tr><td>SMC interrupt mask failures</td><td class="diff-neg">Hundreds</td><td class="diff-pos">0</td></tr>
    <tr><td>Power-selection rejections (<code>SrdyReject</code>)</td><td class="diff-neg">Thousands</td><td class="diff-pos">0</td></tr>
    <tr><td>New controller I2C errors</td><td class="diff-neg">Frequent</td><td class="diff-pos">0</td></tr>
    <tr><td>Charging dropouts</td><td class="diff-neg">Multiple</td><td class="diff-pos">0</td></tr>
    <tr><td>Time to accept AC power</td><td class="diff-neg">53 s to 15+ min</td><td class="diff-pos">231 ms and 315 ms</td></tr>
  </tbody>
</table>
</div>

Zero errors. At 7:23:16.647 AM, port 3 detected the charger, and 231 milliseconds later the Mac accepted AC power and charged straight from 31% to my 80% limit at an average of 62.8W. A second plug-in at 9:12 AM took 315 milliseconds and pulled 62.4W. All four `PortControllerI2cErrCount` counters hadn't moved at all since 9:13 PM the night before (`616 / 594 / 599 / 518`).

Could one loose logic board screw actually cause all of this? It makes a decent amount of sense for a few reasons:
- That exposed gold ring around the screw hole is a conductive mounting pad, so without the screw tightened down, grounding or shielding around that part of the board might not be solid.
- Without that fastener holding that corner of the logic board down, a little bit of board flex could mess with a marginal solder joint or connector. Given that Apple's July 11 intake notes already mentioned an extremely loose Touch ID board from an earlier repair, a loose logic board screw isn't hard to believe.
- If a loose metal screw is sitting free inside the case, it can touch things it shouldn't. In the boardview, components on our `PP1V2_S2` 1.2V I2C pull-up rail are only about 11 mm away from that screw hole.

<br>

## Where things stand

To be fair, it's only been since last night. Most of that time was spent on battery, and we've only had two charging sessions this morning. So I'm going to keep an eye on those four `PortControllerI2cErrCount` counters over the next few days to see if they actually stay at zero through normal use, sleep cycles, and reboots.

Either way, I'm definitely holding off on spending $371 on oscilloscope probes for now.

I went into this 100% sure some leftover app in my Time Machine backup was breaking my Mac, deleted four utilities, booted into Recovery three times, updated macOS, and learned way more about I2C pull-ups than I planned to. And in the end, it looks like it might have just been a single loose screw.

<br>

## References

<p id="ref-0"><a href="https://apphousekitchen.com/how-to-uninstall-aldente-pro/" class="ref-marker">[0]</a> AppHouseKitchen, How to Uninstall AlDente Pro: <a href="https://apphousekitchen.com/how-to-uninstall-aldente-pro/">https://apphousekitchen.com/how-to-uninstall-aldente-pro/</a></p>
<p id="ref-1"><a href="https://apphousekitchen.com/faq/" class="ref-marker">[1]</a> AppHouseKitchen, AlDente FAQ (Apple Silicon SMC reset steps): <a href="https://apphousekitchen.com/faq/">https://apphousekitchen.com/faq/</a></p>
<p id="ref-2"><a href="https://support.apple.com/guide/security/sec8e454101b/web" class="ref-marker">[2]</a> Apple Platform Security, Startup disk security policy control on a Mac with Apple silicon: <a href="https://support.apple.com/guide/security/sec8e454101b/web">https://support.apple.com/guide/security/sec8e454101b/web</a></p>
<p id="ref-3"><a href="https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html" class="ref-marker">[3]</a> Linux Kernel Mailing List, Apple CD3217 / Type-C PHY driver discussion (SMC I2C and interrupt path): <a href="https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html">https://lkml.indiana.edu/hypermail/linux/kernel/2109.2/10295.html</a></p>
<p id="ref-4"><a href="https://www.ti.com/lit/an/scpa069/scpa069.pdf" class="ref-marker">[4]</a> Texas Instruments, I2C Bus Lockup and False Clock Edges (SCPA069): <a href="https://www.ti.com/lit/an/scpa069/scpa069.pdf">https://www.ti.com/lit/an/scpa069/scpa069.pdf</a></p>
<p id="ref-5"><a href="https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098" class="ref-marker">[5]</a> OpenBoardData, Apple 820-02098 reference measurements (RD190, RD191, I2C_SMC_UPC): <a href="https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098">https://openboarddata.org/?a=showboardsolutions&bpath=laptops%2Fapple%2F820-02098</a></p>
<p id="ref-6"><a href="https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40" class="ref-marker">[6]</a> Sensepeek, SQ Series Handsfree Oscilloscope Probes User Guide: <a href="https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40">https://www.batronix.com/files/Sensepeek/2024/UG-SQXX0.pdf#page=40</a></p>
<p id="ref-7"><a href="https://support.apple.com/en-us/100560" class="ref-marker">[7]</a> Apple Repair Manual, MacBook Pro (14-inch, 2021) Logic Board Replacement (T5 screws 923-07039): <a href="https://support.apple.com/en-us/100560">https://support.apple.com/en-us/100560</a></p>

<style>
  .board-photo-grid {
    display: grid;
    grid-template-columns: 1fr;
    gap: 1.25rem;
    margin: 1.75rem 0;
    align-items: start;
  }
  @media (min-width: 600px) {
    .board-photo-grid {
      grid-template-columns: 1.35fr 1fr;
    }
  }
  .board-photo-item {
    margin: 0;
    text-align: center;
  }
  .board-photo-item img {
    width: 100%;
    height: auto;
    display: block;
    border-radius: 8px;
    border: 1px solid var(--table-cell-border);
  }
  .board-photo-item figcaption {
    margin-top: 0.5rem;
    font-size: 0.85em;
    color: var(--post-gallery-caption);
  }
  .img-lightbox-trigger { cursor: zoom-in; }
  #img-lightbox {
    display: none;
    position: fixed;
    inset: 0;
    z-index: 10000;
    align-items: center;
    justify-content: center;
    padding: 40px;
    box-sizing: border-box;
    background: rgba(0, 0, 0, 0);
    backdrop-filter: blur(0px);
    transition: background 0.35s ease, backdrop-filter 0.35s ease;
    cursor: zoom-out;
  }
  #img-lightbox.is-open {
    background: rgba(0, 0, 0, 0.85);
    backdrop-filter: blur(6px);
  }
  #img-lightbox img {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: 8px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5);
    transform: scale(0.85);
    opacity: 0;
    transition: transform 0.35s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.3s ease;
  }
  #img-lightbox.is-open img {
    transform: scale(1);
    opacity: 1;
  }
  .img-lightbox-close {
    position: absolute;
    top: 18px;
    right: 24px;
    font-size: 2em;
    line-height: 1;
    color: rgba(255, 255, 255, 0.8);
    background: none;
    border: none;
    cursor: pointer;
    font-family: sans-serif;
    user-select: none;
  }
  .img-lightbox-hint {
    position: absolute;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    color: rgba(255, 255, 255, 0.55);
    font-family: sans-serif;
    font-size: 0.82em;
    letter-spacing: 1.5px;
    user-select: none;
    pointer-events: none;
  }
</style>

<div id="img-lightbox">
  <button class="img-lightbox-close" aria-label="Close">&#x2715;</button>
  <img src="" alt="">
  <span class="img-lightbox-hint">click anywhere to dismiss</span>
</div>

<script>
  (function () {
    var lightbox = document.getElementById('img-lightbox');
    if (!lightbox) return;
    var lightboxImg = lightbox.querySelector('img');
    var main = document.querySelector('main') || document.body;

    function openLightbox(src, alt) {
      lightboxImg.src = src;
      lightboxImg.alt = alt || '';
      lightbox.style.display = 'flex';
      document.body.style.overflow = 'hidden';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          lightbox.classList.add('is-open');
        });
      });
    }

    function closeLightbox() {
      lightbox.classList.remove('is-open');
      setTimeout(function () {
        lightbox.style.display = 'none';
        lightboxImg.src = '';
        document.body.style.overflow = '';
      }, 350);
    }

    Array.prototype.forEach.call(main.querySelectorAll('img'), function (img) {
      if (img.closest('#img-lightbox')) return;
      img.classList.add('img-lightbox-trigger');
      img.addEventListener('click', function (e) {
        var anchor = img.closest('a');
        if (anchor) e.preventDefault();
        e.stopPropagation();
        openLightbox(img.currentSrc || img.src, img.alt);
      });
    });

    lightbox.addEventListener('click', closeLightbox);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && lightbox.classList.contains('is-open')) closeLightbox();
    });
  })();
</script>
