# 8D.1 — First standalone video download

This staging milestone starts at the [8C merge](https://github.com/landonrivers/LVOVD/pull/54). Its acceptance path is to extract the Windows x64 review ZIP, launch `lvovd.exe`, preview one URL, download Video + Audio and open the saved video. The [roadmap](../ROADMAP.md#8-native-acquisition-editing-and-distribution) lists the remaining Download and distribution stages.

## Using the preview

1. Extract the complete portable package and open `lvovd.exe`. Keep the tools and prerequisites beside it. On Windows the native window uses Evergreen WebView2. [Package contents and verification](windows-portable-review.md)
2. In **Download**, paste the media URL and select **Preview**. Check the source, suggested filename, profile and folder. On first launch LVOVD uses the system Downloads folder if it exists. **Choose folder** selects a destination when the default is unavailable or you want to change it.
3. Select **Download Video**. The queue shows acquisition, processing and saving. A completed save offers **Open File** and **Show in Folder**. If saving fails, choose an available folder and use **Retry Save** while the prepared file is retained. Existing filenames get a numbered suffix.
4. Use **Edit Saved Video** on a saved video row to open that output in Local Media. For a download with multiple outputs, select the video or chapter you want first. Local Media uses an owned copy of the saved file and restores its draft when reopened.
5. **Download History** below Local Media keeps the latest 200 entries across restarts, including saved, failed, and cancelled downloads. Expand a row for the explanation or saved files. **Open File** and **Show in Folder** check that the original file is still at its recorded location. Older rows may show **Location not recorded**.

Use **Delete** to remove one History entry or **Clear All** to remove all entries after confirming. Both actions remove their History shortcuts and leave the saved files on disk.

**Use Again** opens a fresh Preview using the source URL recorded with the download. Review the restored choices and click Download when ready. Manual streams and chapters require a new selection. Earlier desktop records lack the source and options needed for reuse.

A save failure appears in History with its explanation and any files already saved. Use **Retry Save** in the queue to finish saving the prepared files. A successful retry updates the History entry. For a playlist, the entry counts each outcome and preserves the full original selection for **Use Again**.

**Saved with missing extras** means some requested companions were unavailable after acquisition. Open the saved files as usual. The queue and History identify missing thumbnails, metadata and explicit caption languages. For language patterns or exclusions, LVOVD reports when no captions arrived. Use **Use Again** to check available extras in a fresh Preview. If an Extras Only request yields nothing, the failure appears in History.

Each saved Local Media result offers **Open File** and **Show in Folder** while the workbench is open. Save All updates the individual rows for successful files, including numbered copies. A moved or replaced file produces an error.

To edit a video, select **Video + Audio** or **Video Only**, choose a profile and resolution or exact source streams, then click **Edit Source Video** beside Download. The full video opens in Local Media alongside any files already there. Its cuts start from the original timeline. Returning to the same Preview and choices reopens the retained file and its draft.

### 8D.3 playlist downloads

Paste a playlist URL and select **Preview**. Choose items individually or use **All** and **None**. Preview shows up to 100 items without requesting full metadata for each one. Automatic formats, resolution caps, audio conversion and extras apply to the selection. Formats and extras can vary by item. Exact streams, custom ranges and chapters remain single-video choices.

**Download Selected** captures the folder and choices for the whole selection. Items enter the queue in Preview order and save individually. The worker holds source access across the batch, including the randomized 0.5–1-second pauses. **Cancel Playlist** stops the active transfer and pending items in that batch. A provider rejection stops the remaining items and preserves earlier saves. On confirmed quit, active and waiting downloads cancelled by shutdown remain in History with their reviewed choices.

To edit the selected videos, choose **Video + Audio** or **Video Only** and click **Add Selected to Local Media**. The workbench reserves room for the full selection before requesting any files. Waiting and acquiring videos appear in **Files**. The workbench imports one inspected source at a time using the selected profile and resolution, with the same paced source access as Download. **Cancel playlist import**, **Remove File** on a waiting or acquiring item, or a failed item stops the remaining acquisitions. Files already added stay available. The import uses the workbench's storage allowance and creates no exports, processing jobs or History entries.

Download History groups saved playlist outputs under the playlist title, including companion files. A partially saved batch lists the outputs that finished saving. **Use Again** opens a fresh Preview of the playlist and restores the batch choices and still-available items from the original selection. It flags missing items and leaves new items unchecked. Older History rows keep the source and settings they originally recorded.

The [parity register](v3-feature-parity.md) tracks queue, platform and live-provider acceptance.

The focused Windows WebView2 test selected two generated playlist items and verified both saved files with FFprobe at the chosen 360p cap. The Rust test exercised an empty queue after invalid selection, Preview order, deduplication, the courtesy pause, an HTTP 403 with no retry, and cancellation before the next request. The separate live Download check is recorded below. Live playlist intake and other platform checks remain pending.

The local Windows playlist intake test cancelled the first transfer before publication, confirmed the second transfer never started, then imported both 360p sources into Local Media. It verified the first source was selected and that exports, the Download queue, and History stayed unchanged. A generated Rust fixture rejected the second of three intake items and verified that the first import and the preexisting workbench source survived. Packaged and cross-platform intake acceptance remain pending.

The local Windows History test grouped two saved videos and their JSON companions. After a fixture item was replaced, Use Again restored the selected profile, 360p cap and metadata choice, selected the remaining matching item, and flagged the missing item. The test confirmed no new Download job or media transfer. A Rust history test confirmed group receipts and settings survive restarting the store, including recovery after a write was blocked.

The focused Windows WebView2 follow-up removed a waiting file while the first playlist transfer was held. The remaining acquisition stopped and the pending rows cleared. A subsequent import published both files. Generated-media Rust tests verified that a competing Preview reached the provider only after the next item in both playlist workflows, that removing a waiting item preserved files already imported, and that reopening History after shutdown showed both the active and queued downloads as cancelled.

### Local stabilization checks

The Windows WebView2 playlist check closed the application and started a new process with the same isolated data folder. The grouped History entry restored two videos and two metadata files with individual Open File and Show in Folder actions. Use Again restored the matching playlist selection, Maximum Quality, the 360p cap and metadata. The queue stayed empty and the provider saw no media transfers. Native relaunch with interrupted jobs and the other launch platforms still need acceptance.

The focused Windows Download check followed job identities across the 20-row page boundary. It verified the saved streams, chapter order, caption files, a missing language with no exports, and a metadata-only partial result when captions were also requested. The queue and History both reported the omitted language. A disconnected destination allowed a save retry without another acquisition. The Rust companion test preserved a partial-save warning across retry and a History store restart.

On 2026-12-11, a local Windows x64 release-profile build used an isolated application identity and the four tools verified against the existing review ZIP. The Windows accessibility test saved two generated chapters, two creator captions and one metadata file with a missing-caption warning. An unavailable caption alone produced a failed History entry without publishing a file. The separate opt-in Playlist scenario selected two short maintainer-owned videos with a 360p cap. Both saved MP4s contained 640 × 360 H.264 video and AAC audio and decoded completely. This covers the local executable and bundled tools. The final staging ZIP still requires its own smoke test.

For focused development, build with the test driver, then use `npm run test:desktop:native -- --download-only` or `npm run test:desktop:native -- --playlist-only`. Rebuild the ordinary application without the driver before handing it off.

## How the implementation fits together

JavaScript submits a URL once for Preview. Rust validates the URL, supervises yt-dlp, normalizes its metadata and returns an opaque preview ID. The Download command takes that ID and the native destination ID. Rust captures the source choice, output name and folder when the job enters the queue. A later folder change cannot redirect it. The privileged window renders provider text literally. Optional network artwork is bounded, checked and re-encoded as a small JPEG in Rust.

The worker shares the remote acquisition slot with Preview. Subscribers receive the latest revision through a Tauri channel. Closing a view does not own or stop a job. Rust validates the prepared output and keeps it available during saving. Publishing a completed temporary file avoids overwriting a user's existing file. Open and reveal accept a saved job identity. The backend checks the saved file before handing it to the OS.

Some direct video URLs expose a visual format or media container but omit codec metadata. The desktop can attempt the reviewed single-video download in that case. FFprobe must confirm the resulting file has both audio and video before LVOVD publishes it. A restriction, missing stream or unavailable source produces an error.

The Download queue displays up to 20 jobs per page in admission order. **Previous** and **Next** move through the queue while downloads continue. A failed download leaves the queue and a notice links to its explanation in Download History. Each page keeps the saved-file actions for its rows and **Retry Save** for failed saves. Saved and cancelled rows expire after one hour. Saved files remain available through Download History. A failed save keeps its prepared file for retry or confirmed shutdown.

Local checks admitted 261 queued jobs in Rust and verified that cancelling one on the last page left the first page intact. The interface test checked that a delayed earlier-page update leaves the current page in place and that saved-file actions and Retry Save use the selected job on the second page.

A Windows generated-media check forced a download failure, verified that it was excluded from the queue and its count, and found the failure in History after reopening the store. A separate save failure remained in the queue and succeeded on retry. The local Chromium test covered the failure notice and History link.

## Acceptance evidence

The controlled test uses generated video and audio served by a fixture and the real provider tools. The fixture server supplies source media only. The released desktop program handles application operations through native commands. Tests cover initial Download navigation, reviewed source and destination, cancellation, interrupted saving, retry and name collisions. The Local Media regression scenarios exercise a delayed removal response after a change of workbench and retrying interrupted playback on the same selection.

Record the exact Windows package checksum, OS, bundled tools, controlled test outcome and separate live-provider outcome on its review PR. Keep source URLs, media titles, filenames and user profile paths out of public receipts. Development webviews, mocked commands and locally built artifacts each have a different evidentiary scope. Clean-machine acceptance requires the extracted CI artifact. Four-platform verification and remaining capabilities are tracked in the [parity register](v3-feature-parity.md).


## 8D.2 single-video options

The desktop Download view now builds its content, format, resolution, chapter, caption and SponsorBlock choices from the current Preview. Rust captures a typed plan and the selected destination at admission. Exact streams and chapter selections require a fresh metadata check before acquisition. Video modes remux to MP4. Source Audio keeps its acquired bytes. M4A, MP3, Opus, FLAC and WAV run the released Download conversion policy on the acquired audio.

Each chapter uses a private directory. Only requested file types can be published. Each saved file has its own receipt for Open File and Show in Folder. If saving fails partway, Retry Save continues with the first unpublished file. The chosen folder applies to the remaining outputs.

The Rust tests compare provider flags against the released JavaScript policy and probe actual conversions from compressed audio. An offline provider fixture exercises separate streams, a custom range, ordered chapters, original audio, both caption sources, JPG and JSON. A loopback SponsorBlock fixture counts requests and FFprobe checks the marked chapters and shortened output. The native fixtures exercise metadata-only acquisition, a video with a JSON companion, and a generated DASH URL. The DASH workflow selects exact streams, downloads source audio and each audio conversion, and checks the saved codecs with FFprobe. The [feature register](v3-feature-parity.md) lists outstanding evidence for each capability.

Edit Source Video uses the same reviewed source choices and acquisition slot as Download. Rust reserves space in the active workbench, acquires the selected streams into owned storage, and inspects the result before adding it to Files. Download ranges, chapters, extras and SponsorBlock settings stay on the Download form. Editing needs no output folder. Cancelling the acquisition releases its temporary files and preserves earlier sources and their drafts.

### YouTube caption selection

The maintainer confirmed the previously failing single video worked after the caption fix with **Creator and automatic** and language `en`. This is one local live retest. The source identity is private.

For a single YouTube video, **Creator and automatic** keeps the creator track first. When automatic captions are needed and Preview lists an exact original such as `en-orig`, the provider receives that ID for a plain `en` request. History and the published filename retain `en`. Explicit original IDs, language patterns, exclusions, playlists and other providers keep their existing selection rules.

The [upstream report](https://github.com/yt-dlp/yt-dlp/issues/13831) describes HTTP 429 responses for translated captions. A local test with real yt-dlp served 429 for the plain alias and timed text for its original. Extras Only returned one English SRT with the expected cue and made no request to the limited alias. A French request with no matching original failed without switching languages. The separate diagnostic test checks caption-specific errors. Both download regression tests passed with generated sources. These checks do not establish availability on YouTube or replace packaged acceptance. If both IDs use the same limited endpoint, the provider can still refuse the request.

### Edit Source Video acceptance

At `0b1559f`, Windows, Linux, Intel macOS and Apple Silicon passed the native handoff. A generated source offered competing streams. Maximum Quality at 720p acquired VP9 and Opus exactly once each. A 0.25–0.50 s Download range and a JSON extra stayed on the form while the editor received the full video. An unchanged processing result matched the source video and audio packet hashes. Returning to the same choices reused the file and its cut. Cancelling another acquisition preserved that draft, and selecting exact H.264 video and Opus audio added a second file. The Download queue and destination stayed unchanged. [Native platform receipts](https://github.com/landonrivers/LVOVD/actions/runs/46114748713)

The Windows package test launched the extracted release executable, selected the format in the native Preview, and read the resulting Media Details and full editor endpoint. Bundled FFprobe compared both packet sequences in the inspected workbench original with the generated inputs. Processing that source unchanged prepared a Matroska result. [Windows package test](https://github.com/landonrivers/LVOVD/actions/runs/46114748713/job/140885976426) · [Tested ZIP and receipt](https://github.com/landonrivers/LVOVD/actions/runs/46114748713/artifacts/15251378326)

The inner Windows ZIP had SHA-256 `716a5ab5a412fecec458c8b79c17fd410cb949bde826b0cfe383da21de33eae1`. All 573 manifest entries matched after extraction. On a Windows 10 workstation, the same executable opened the full 1.008 s fixture and saved an unchanged 17,778-byte MKV through the native dialog. The owned original and saved copy had identical bytes. Bundled FFprobe also matched every video and audio packet with the selected fixture tracks.

### Packaged Download checks

On Windows 10 x64 (build 19045), the [review ZIP from PR head `b7ed452`](https://github.com/landonrivers/LVOVD/actions/runs/44875649464/artifacts/14695684777) had SHA-256 `c18a5fe382f754a9bfb0f1142d2503e3281c575ae95950e072a31ac29e49d48d`. After verifying the ZIP and its file manifest, the test launched the extracted `lvovd.exe` and selected the options in its native window. The bundled FFmpeg and FFprobe independently inspected the files saved in the selected destination.

| Selection in Download | Observation on saved output |
|---|---|
| Chapters 1 and 3 of a three-chapter fixture | Two separate H.264/AAC MP4s carried the correct chapter numbers. Their durations and decoded frame colors matched the two-second opening and four-second ending. The middle chapter produced no file. |
| English and French creator subtitles, Extras Only | Two SRT companions contained their respective language cues at the expected times. A separate request for an unavailable language ended in Failed and saved nothing. |
| Creator, Automatic, and both on a live source | Five SRT exports had a single SubRip stream and timed text. When both sources offered English, the combined choice matched the creator captions. For a language offered only as automatic, the combined choice matched the automatic captions. |
| SponsorBlock Off, Mark, and Remove on the same live source | All three MP4s fully decoded with video and audio. Off had no SponsorBlock marker. Mark preserved duration and placed the outro at the independently checked bounds. Remove shortened playback by the approximately 124-second interval within one second and left no outro marker. The offline request-count test separately checks that Off sends zero SponsorBlock requests. |

The Windows package test uses `desktop/test/packaged-download-options.ps1`. CI repeats the synthetic chapter and caption cases. Live source identifiers, captions and media stay outside the repository. The platform receipts and remaining acceptance cases are tracked per capability in the [parity register](v3-feature-parity.md).

The same Windows review ZIP also exercised **Extras Only** on a maintainer-owned Short. Thumbnail alone saved one decodable JPEG. Metadata alone saved one `.info.json` with the expected video ID and the title shown in Preview. Selecting both produced the two companions in one job. The destination contained exactly the requested new files after each save.

The [four native gates at `6398c46`](https://github.com/landonrivers/LVOVD/actions/runs/44954366282) repeated those choices with generated artwork and counted zero source-media reads. The exported JPEG retained the test PNG's dimensions and color. With no advertised artwork, the thumbnail option was disabled. A thumbnail-only job whose image request returned HTTP 403 ended in Failed and published nothing. The first Linux run stopped during fixture generation because its CI FFmpeg lacked PNG support. The corrected recipe enables zlib explicitly. Metadata selection in History reuse remains an 8D.4 acceptance case.

For live acceptance, use a video or playlist the maintainer owns and has supplied for testing. On the same verified Windows review ZIP, the `AutomaticCaptions` scenario saved two SRTs from a maintainer-owned Short that offered only automatic captions. FFprobe identified each as SubRip, and their timed cues matched between Automatic and the combined mode. The Short had no published skip segments. Use generated segments for repeatable Mark and Remove tests.

In the native test build, real yt-dlp can read a generated extractor result from the test configuration folder for one exact loopback URL. That source offers distinct creator and automatic cues, generated media and a local SponsorBlock service. The app performs selection, processing and saving through its normal native commands. Tests read the exported subtitles, count requests and probe the marked intervals and removed duration. Release builds exclude the fixture input.

At `ebafe08`, the [four native platform gates](https://github.com/landonrivers/LVOVD/actions/runs/44933999779) exercised all three caption choices and their language suggestions. The tests read each saved SRT to distinguish creator preference from automatic fallback. SponsorBlock Off sent zero segment requests. Mark preserved the selected intervals for a subset and for all nine categories. Remove requested only the outro and shortened the 20-second fixture to 10 seconds, preserving both audio and video.

### Desktop Download layout

Download opens above the active queue and Local Media. The header shortcuts move to sections of the same scrolling screen. Settings is separate. Enter a URL, preview the source, then choose content, video format and resolution. Opening a disclosure leaves its heading in its column. The content and profile cards support clickable labels and arrow-key navigation. Starting a download keeps its preview available. Queue rows show the current stage, available speed and ETA, and a berry-red progress bar with a small berry at its leading edge. An unknown amount is shown without a percentage.

The native webview tests exercise the editor and Download at 1280×720 and 960×640. The separate Windows ZIP check measures its window against the runner’s available display area. When the hosted display is too small for 1280×720, the full-size package check runs on a workstation with sufficient space. Record the actual measured sizes with the package receipt.

The corner [artwork](../desktop/manuscript-corner.webp) was generated with ImageGen and scaled to a transparent 320-pixel WebP with FFmpeg. The four corners reuse this one asset.

<details>
<summary>Manuscript ornament prompt</summary>

Create one isolated L-shaped upper-left corner ornament for a medieval illuminated manuscript border. A hand-inked hawthorn vine with dark oak-green acanthus leaves, three small crimson berry clusters, and slender burnished ochre-gold curlicues. Strong woodcut black outlines, flat pigment and fine hatch marks. Equal horizontal and vertical tapered arms grow from the upper-left corner narrowly along the top and left edges of a square. Keep the lower right three quarters completely transparent. Designed to be legible at a small screen size on warm parchment. No paper, text, letters, frame rules, background, shadow or UI.

</details>

### Automatic profile selection

The verified Windows review ZIP and the released v2.7 selector each downloaded seven MP4s from the same generated DASH sources. FFprobe compared both saved streams with the selected input tracks, including dimensions, codec configuration and the ordered SHA-256 hashes of every encoded packet.

| Source offering | Profile | Height cap | Video saved | Audio saved |
|---|---|---|---|---|
| Separate streams | Compatible MP4 | Best available | 360p H.264 | AAC |
| Separate streams | Maximum Quality | Best available | 1080p AV1 | Opus |
| Separate streams | Maximum Quality | 720p | 720p VP9 | Opus |
| Separate streams | Maximum Quality | 360p | 360p H.264 | Opus |
| Combined files only | Compatible MP4 | Best available | 360p H.264 | AAC |
| Combined files only | Maximum Quality | Best available | 1080p AV1 | Opus |
| Only VP9 and Opus available | Maximum Quality | Best available | 720p VP9 | Opus |

The profile fixture serves one-second generated tracks over loopback. Its generator is checked in beside the inputs so the test can exercise VP9 and AV1 remuxing on platforms that lack those encoders. Profile choice and resolution caps apply to the tracks available from each source.

The [platform run at `9197d02`](https://github.com/landonrivers/LVOVD/actions/runs/45084520590) passed all seven cases on Windows x64, Linux x64 and both macOS architectures. The Windows job repeated them through the extracted release-profile ZIP. Preview disabled Compatible MP4 for the VP9/Opus-only source.

The resolution fixture advertises eleven distinct heights from 144p to 8640p. The options change when switching between profiles or between Video + Audio and Video Only. A direct source with unknown dimensions offers only the uncapped choice. Audio Only and Extras Only clear the cap from the request.

A local run of the extracted Windows release build from `1265be5` verified all four menus and nine saved outputs. The seven video cases above matched the expected source packets. Switching away from a 144p cap saved the original Opus packets for Source Audio and a single JSON file for Extras Only. The ZIP SHA-256 was `b5af9f48ac635e2a0b2174219a98a41d8205caf01ec802e2002987311d1364dd`.

The [four platform gates at `0ceee41`](https://github.com/landonrivers/LVOVD/actions/runs/45335550539) passed the compact Download and Local Media checks, the radio choices and the resolution cases. The [Windows package job](https://github.com/landonrivers/LVOVD/actions/runs/45335550539/job/138246891605) also passed all nine profile and resolution outputs and the four chapter/caption fixture outputs. The register records single-media resolution as Verified. Playlist resolution presets remain part of 8D.3.
