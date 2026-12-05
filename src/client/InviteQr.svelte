<script lang="ts">
  import { onMount } from "svelte";
  import { toQrPath } from "@marianmeres/svelte-qrcode";
  import { icons } from "./icons";

  let { url, roomCode }: { url: string; roomCode: string } = $props();
  const qr = $derived(toQrPath(url, "quartile", 4));
  let imageFile = $state<File | null>(null);
  let downloadUrl = $state("");
  let status = $state("Preparing QR image...");
  let failure = $state("");
  let sharing = $state(false);
  const canShare = $derived(!!imageFile && typeof navigator.share === "function" &&
    typeof navigator.canShare === "function" && navigator.canShare({ files: [imageFile] }));

  onMount(() => {
    let cancelled = false;
    async function prepare() {
      try {
        // Draw the QR outline directly: the content security policy does not allow data: images.
        const canvas = document.createElement("canvas");
        canvas.width = 1024; canvas.height = 1024;
        const context = canvas.getContext("2d");
        if (!context) throw new Error("Canvas is unavailable");
        context.fillStyle = "#ffffff"; context.fillRect(0, 0, 1024, 1024);
        context.scale(1024 / qr.size, 1024 / qr.size);
        context.fillStyle = "#171719"; context.fill(new Path2D(qr.path));
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(value => value ? resolve(value) : reject(new Error("PNG encoding failed")), "image/png");
        });
        if (cancelled) return;
        imageFile = new File([blob], `monk-room-${roomCode}.png`, { type: "image/png" });
        downloadUrl = URL.createObjectURL(imageFile);
        status = "";
      } catch (error) {
        if (cancelled) return;
        failure = "Could not prepare the QR image. Copy the invite link instead.";
        status = "";
        console.error("Monk invitation QR image failed", error);
      }
    }
    void prepare();
    return () => {
      cancelled = true;
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    };
  });

  async function share() {
    failure = ""; status = ""; sharing = true;
    try {
      if (!imageFile) throw new Error("The QR image is not ready");
      await navigator.share({ title: `Join Monk room ${roomCode}`, files: [imageFile] });
      status = "QR code opened for sharing.";
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") status = "Sharing canceled.";
      else {
        failure = "Could not share the QR image. Download the QR code instead.";
        console.error("Monk invitation QR sharing failed", error);
      }
    } finally { sharing = false; }
  }
</script>

<figure class="invite-qr">
  <div class="invite-qr-image" role="img" aria-label="QR code to join Monk room {roomCode}">
    <svg aria-hidden="true" viewBox="0 0 {qr.size} {qr.size}">
      <rect width="100%" height="100%" fill="#ffffff" /><path d={qr.path} fill="#171719" />
    </svg>
  </div>
  <figcaption>Scan to join room {roomCode}.</figcaption>
</figure>
<div>
  {#if canShare}
    <button type="button" id="action-share-qr" class="secondary" disabled={sharing} aria-busy={sharing} onclick={share}>
      <img class="ui-icon" src={icons.invite} alt="" aria-hidden="true" />Share QR code
    </button>
  {/if}
  {#if downloadUrl && imageFile}
    <a id="action-download-qr" class="qr-download" href={downloadUrl} download={imageFile.name}>
      <img class="ui-icon" src={icons.download} alt="" aria-hidden="true" />Download QR code
    </a>
  {/if}
</div>
{#if status}<p class="radar-note" role="status">{status}</p>{/if}
{#if failure}<p class="error" role="alert">{failure}</p>{/if}
