// The bookmarklet a webhook offers: it sends the page it is pressed on (address, title, selection).

import type { WebhookMethod } from "./contract.ts";

/** A bookmarklet posting the page's address, title and selection (no-cors: it needs no answer). */
export function bookmarklet(url: string, methods: readonly WebhookMethod[]): string {
	if (methods.includes("POST")) {
		return `javascript:(()=>{fetch(${JSON.stringify(url)},{method:"POST",mode:"no-cors",headers:{"content-type":"text/plain"},body:JSON.stringify({url:location.href,title:document.title,selection:String(getSelection())})})})()`;
	}
	return `javascript:(()=>{const u=new URL(${JSON.stringify(url)});u.searchParams.set("url",location.href);u.searchParams.set("title",document.title);new Image().src=u.href})()`;
}
