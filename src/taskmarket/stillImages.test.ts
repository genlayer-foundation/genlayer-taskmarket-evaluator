import {describe,expect,it} from "vitest";
import sharp from "sharp";
import {sha256} from "viem";
import {imageFormat,renderStill} from "./stillImages.js";
import {entryPolicy,inputs,juryProgram,pinJuryPolicy} from "./bradbury.js";
import {Journal} from "./store.js";
import {digest,type Evidence,type Job} from "./model.js";
import {postedTerms} from "./postedTerms.js";
import {readFileSync} from "node:fs";

const source = () => sharp({create:{width:450,height:300,channels:4,background:"#0099eeff"}});
describe("verified still image rendering",()=>{
  it.each(["png","jpeg","webp"] as const)("decodes %s only when manifest and bytes agree",async format=>{
    const data=await source().toFormat(format).toBuffer();
    const file={mimeType:"image/"+format,fileName:"demo."+format};
    expect(imageFormat(file)).toBe(format);
    expect(imageFormat({...file,mimeType:"application/octet-stream; charset=utf-8"})).toBe(format);
    expect(imageFormat({...file,mimeType:"image/gif"})).toBeUndefined();
    const image=await renderStill(data,format,1);
    expect(image).toMatchObject({source:format,width:450,height:300,previewWidth:450,previewHeight:300});
    const bytes=Buffer.from(image!.jpeg,"base64");
    expect(bytes.subarray(0,11).toString("hex")).toBe("ffd8ffe000104a46494600");
    expect(image!.sha256).toBe(sha256(bytes).slice(2));
    expect((await sharp(bytes).metadata()).format).toBe("jpeg");
    expect(await renderStill(data,format==="png"?"jpeg":"png",1)).toBeUndefined();
    expect(await renderStill(data.subarray(0,data.length-14),format,1)).toBeUndefined();
    expect(await renderStill(data,format,3)).toBeUndefined();
  });

  it("normalizes EXIF orientation, removes metadata and bounds the shared byte budget",async()=>{
    const bytes=await source().withMetadata({orientation:6}).jpeg().toBuffer();
    const rendered=await renderStill(bytes,"jpeg",2);
    expect(rendered).toMatchObject({width:450,height:300,previewWidth:300,previewHeight:450});
    const preview=Buffer.from(rendered!.jpeg,"base64");
    expect(preview.length).toBeLessThanOrEqual(65536);
    expect((await sharp(preview).metadata()).exif).toBeUndefined();
  });

  it("never passes a GIF, APNG or animated WebP to the jury as a still",async()=>{
    expect(imageFormat({fileName:"art.gif",mimeType:"image/gif"})).toBeUndefined();
    const gif=await source().gif().toBuffer();
    expect(await renderStill(gif,"png",1)).toBeUndefined();
    const png=await source().png().toBuffer();
    // A PNG reader may silently skip the animation control chunk.
    const apng=Buffer.concat([png.subarray(0,33),Buffer.from("000000086163544c0000000200000000f38d9370","hex"),png.subarray(33)]);
    expect(await renderStill(apng,"png",1)).toBeUndefined();
    const frames=Buffer.concat([Buffer.alloc(64*64*3,40),Buffer.alloc(64*64*3,200)]);
    const webp=await sharp(frames,{raw:{width:64,height:128,pageHeight:64,channels:3}}).webp({delay:[100,100]}).toBuffer();
    expect((await sharp(webp).metadata()).pages).toBe(2);
    expect(await renderStill(webp,"webp",1)).toBeUndefined();
    expect(await renderStill(Buffer.from("<svg/>"),"png",1)).toBeUndefined();
  });

  it("rejects disproportionate dimensions before rendering",async()=>{
    const data=await sharp({create:{width:8193,height:1,channels:3,background:"red"}}).png().toBuffer();
    expect(await renderStill(data,"png",1)).toBeUndefined();
    const huge=await sharp({create:{width:4001,height:4000,channels:3,background:"red"}}).jpeg().toBuffer();
    expect(await renderStill(huge,"jpeg",1)).toBeUndefined();
  });

  it("uses the same bounded pixels for a large noisy attachment and flattens transparent areas",async()=>{
    const raw={width:1700,height:950,channels:3 as const};
    const noise=Buffer.alloc(raw.width*raw.height*raw.channels);
    let seed=470;
    for (let i=0;i<noise.length;i++) {
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      noise[i]=seed>>>24;
    }
    const data=await sharp(noise,{raw}).png().toBuffer();
    const first=await renderStill(data,"png",2);
    expect(first?.jpeg).toBeTruthy();
    expect(first?.previewWidth).toBeLessThan(1536);
    expect(Buffer.byteLength(first!.jpeg,"base64")).toBeLessThanOrEqual(65536);
    expect(await renderStill(data,"png",2)).toEqual(first);
    const blank=await sharp({create:{width:24,height:24,channels:4,background:"#ff000000"}}).png().toBuffer();
    const still=await renderStill(blank,"png",1);
    const pixel=await sharp(Buffer.from(still!.jpeg,"base64")).raw().toBuffer();
    expect([...pixel.subarray(0,3)]).toEqual([238,238,238]);
  });
});

describe("still image jury enrollment",()=>{
  it("leaves room for the deployment descriptor under the measured Bradbury limit",()=>{
    // Testnet accepted 37,531 bytes but refused 39,563 at gas estimation.
    // Reserve room for the list of staged chunks even for noisy images.
    expect(juryProgram("still-images/v1").length).toBeLessThanOrEqual(36_500);
    expect(juryProgram("still-images/v2").length).toBeLessThanOrEqual(36_500);
    expect(sha256(juryProgram("still-images/v1"))).toBe("0x4b5085b8d9d35d9ca3787c501328a42e4c19403e65e5365c06f3a4efd75c76f1");
  });

  it.each([["","automatic"],["\nWeb evidence: none","files"],["\nWeb evidence: example.org","listed"]])(
    "binds the pinned image and source policy for only its own entry %s", async(suffix,mode)=>{
      const db=new Journal(":memory:");
      try {
        const description="Submit your illustration."+suffix;
        const id=digest(description);
        const agreement=postedTerms({description,mode:"bounty",reward:1_000_000n,feeBps:0});
        db.track(id,agreement,id,undefined,description);
        const job=db.get(id)!;
        const base=(JSON.parse(readFileSync("examples/taskmarket/settled-pilot.json","utf8")) as Job).evidence!;
        const image=await renderStill(await source().png().toBuffer(),"png",1);
        const picture:Evidence={...base,taskId:id,files:[{name:"art.png",text:"",keccak256:digest("file"),image}]};
        job.bountyEntries=[picture,{...base,taskId:id,submitTx:digest("other")}];
        job.judgments=job.bountyEntries.map((e,i)=>({milestone:"Entry "+i,entryTx:e.submitTx}));
        await pinJuryPolicy(job,()=>db.save(job),async()=>5n);
        const [visual,text]=job.judgments;
        const args=inputs(job,visual);
        expect(JSON.parse(args[3])).toMatchObject({comparison_policy:"still-images/v2",image_sources:mode});
        const old=inputs({...job,imagePolicy:"still-images/v1"},visual);
        expect(JSON.parse(old[3])).toMatchObject({comparison_policy:"still-images/v1",image_sources:mode});
        expect(JSON.parse(args[1])[0].image).toEqual(image);
        expect(inputs(db.get(id)!,visual)).toEqual(args);
        expect(entryPolicy(job,text)).toBe(job.juryPolicy);
        expect(JSON.parse(inputs(job,text)[3]).comparison_policy).toBe(job.juryPolicy);
        expect(juryProgram(entryPolicy(job,visual))).not.toEqual(juryProgram(entryPolicy(job,text)));
        expect(()=>inputs({...job,imagePolicy:undefined},visual)).toThrow("enrolled");
        db.track(digest("older"),agreement,id);
        db.track(digest("older"),agreement,id,undefined,description);
        expect(db.get(digest("older"))?.imagePolicy).toBeUndefined();
      } finally {db.close();}
    });
});
