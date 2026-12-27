<script setup lang="ts">
import { onMounted,ref } from "vue";
import { t } from "../i18n";
import Icon from "./ui/StudioIcon.vue";

type Preview={title:string;publisher:string;contact:string;url:string;token:string;bytes:number;enable:boolean;replace:boolean};
const props=defineProps<{base:string;pathId?:string}>();
const emit=defineEmits<{close:[]}>();
const dialog=ref<HTMLDialogElement>(),plan=ref<Preview>();
const repo=ref(""),slug=ref(""),title=ref(""),publisher=ref(""),contact=ref("");
const error=ref(""),busy=ref(false),url=ref(""),copied=ref(false);
const homepage=ref(false);
onMounted(async()=>{
  dialog.value?.showModal();
  try {
    const res=await fetch(props.base+"web/scene.json"+(props.pathId?"?path="+props.pathId:""),{mode:"same-origin",redirect:"error"});
    if(!res.ok) throw Error();
    const scene=await res.json();
    title.value=scene.title;
    publisher.value=scene.publisher;
    contact.value=scene.contact;
    slug.value=scene.title.normalize("NFD").toLowerCase().replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,63);
  } catch {error.value=t("flight.sceneUnavailable");}
  try {repo.value=localStorage.getItem("livecam.publicRepo")??"";} catch {}
});
async function submit() {
  if(busy.value || url.value) return;
  busy.value=true;error.value="";
  const preview=plan.value;
  try {
    const body=preview ? {token:preview.token} :
      {repo:repo.value,slug:homepage.value?"":slug.value,id:props.pathId??"",credits:{title:title.value,publisher:publisher.value,contact:contact.value}};
    const response=await fetch(props.base+"pages/"+(preview?"publish":"preview"),{
      method:"POST",mode:"same-origin",credentials:"omit",redirect:"error",
      headers:{"Content-Type":"application/json"},body:JSON.stringify(body),
    });
    const data=await response.json();
    if (!response.ok) throw Error(data.error);
    if (preview) {
      if (data.url!==preview.url) throw Error(t("pages.failed"));
      url.value=data.url;
      try {localStorage.setItem("livecam.publicRepo",repo.value);} catch {}
    } else plan.value=data;
  } catch(reason) {
    error.value=(reason as Error).message || t("pages.failed");
    plan.value=undefined;
  } finally {busy.value=false;}
}
async function copy() {
  try {await navigator.clipboard.writeText(url.value);copied.value=true;}
  catch {error.value=t("pages.copyManually");}
}
</script>

<template>
  <dialog id="pages-panel" ref="dialog" aria-labelledby="pages-heading" @close="emit('close')" @cancel="busy && $event.preventDefault()" @keydown.stop>
    <form @submit.prevent="submit">
      <header><h2 id="pages-heading">{{ t("pages.title") }}</h2>
        <button type="button" :aria-label="t('common.close')" :disabled="busy" @click="dialog?.close()"><Icon name="x"/></button>
      </header>
      <template v-if="url">
        <strong>{{ t("pages.sent") }}</strong>
        <a id="pages-url" :href="url" target="_blank" rel="noopener noreferrer">{{ url }}</a>
        <p>{{ t("pages.wait") }}</p>
        <button class="action" id="pages-copy" type="button" @click="copy"><Icon name="copy"/>{{ t(copied?'pages.copied':'pages.copy') }}</button>
      </template>
      <template v-else-if="plan">
        <div class="summary">
          <strong>{{ plan.title }}</strong>
          <p>{{ plan.publisher }} · {{ plan.contact }}</p>
          <p>gh-pages · {{ Math.ceil(plan.bytes/1024) }} KiB</p>
          <output>{{ plan.url }}</output>
        </div>
        <p>{{ t('pages.visible') }}</p>
        <p v-if="plan.enable" class="notice">{{ t("pages.enable") }}</p>
        <p v-if="plan.replace" class="notice">{{ t(homepage ? "pages.replaceHome" : "pages.replace") }}</p>
        <footer>
          <button id="pages-edit" type="button" :disabled="busy" @click="plan=undefined">{{ t("flight.back") }}</button>
          <button id="pages-confirm" type="submit" :disabled="busy" class="action"><Icon name="upload"/>{{ t(busy?"pages.sending":"pages.confirm") }}</button>
        </footer>
      </template>
      <template v-else>
        <p>{{ t("pages.intro") }}</p>
        <label>{{ t("pages.repo") }}<input id="pages-repo" v-model.trim="repo" placeholder="usuario/repositorio" required maxlength="140" spellcheck="false"></label>
        <label v-if="!homepage">{{ t("pages.slug") }}<input id="pages-slug" v-model.trim="slug" required pattern="[a-z0-9][a-z0-9\-]{0,62}" maxlength="63" spellcheck="false"></label>
        <label class="home"><input id="pages-home" v-model="homepage" type="checkbox">{{ t("pages.home") }}</label>
        <label>{{ t("flight.title") }}<input id="pages-title" v-model.trim="title" maxlength="128" required></label>
        <label>{{ t("flight.publisher") }}<input id="pages-publisher" v-model.trim="publisher" maxlength="128" required></label>
        <label>{{ t("flight.contact") }}<input id="pages-contact" v-model.trim="contact" maxlength="128" required></label>
        <small>{{ t("pages.local") }}</small>
        <button id="pages-review" type="submit" :disabled="busy" class="action">{{ t(busy?"pages.checking":"pages.review") }}<Icon name="chevronRight"/></button>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
    </form>
  </dialog>
</template>
<style scoped>
dialog { margin:auto;width:min(428px,94vw);max-height:92dvh;overflow:auto;box-shadow:0 24px 80px #0007;border:1px solid #354046;
  background:#1a2125;color:#f4f8f7;border-radius:14px;padding:20px; }
dialog::backdrop {background:#040709ab;}
form {display:grid;gap:14px;}
header,footer,button {display:flex;justify-content:space-between;align-items:center;}
h2 {font-size:17px;letter-spacing:-.02em;font-weight:660;}
button {border-radius:7px;min-width:32px;min-height:32px;justify-content:center;gap:8px;cursor:pointer;}
button:hover {background:#2b3439;}
button:disabled {opacity:.65;cursor:progress;}
button svg {width:16px;height:16px;}
.action {min-height:40px;background:#a9efd3;color:#152f27;padding-inline:15px;font-weight:660;}
.action:enabled:hover {background:#c5ffe9;}
label {display:grid;gap:5px;}
.home {display:flex;align-items:center;gap:9px;color:#d0dedd;accent-color:var(--studio-accent);}
input {padding:8px 10px;border-radius:6px;background:#11171a;border:1px solid #33434a;min-width:0;}
p,small {color:#b1c2c7;line-height:1.5;overflow-wrap:anywhere;}
.notice,[role=alert] {color:#ffc399;}
.summary {display:grid;gap:6px;min-width:0;}
a,output {color:#aaefd3;overflow-wrap:anywhere;}
a {text-decoration:underline;}
</style>
