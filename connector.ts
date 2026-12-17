import { Connector, Media } from "@chili-publish/studio-connectors";

// How each file type is delivered:
//   jpg / jpeg / png : original file (GraFx places these directly)
//   tif / tiff       : converted to PNG by Bynder DAT (keeps transparency), for every preview and for output
//   pdf              : DAT PNG for editor previews (transparent), original PDF for output (vector)
const ORIGINAL_EXTENSIONS = ["jpg", "jpeg", "png"];
const DAT_EXTENSIONS = ["tif", "tiff"];
const PDF_EXTENSIONS = ["pdf"];

// File types that can be listed in the "allowedFileTypes" option, and the Bynder
// extensions each one admits. "tiff" also admits ".tif", which is how Bynder usually stores TIFFs.
const ACCEPTED_FILE_TYPE_OPTIONS: Record<string, string[]> = {
    jpg: ["jpg"],
    jpeg: ["jpeg"],
    png: ["png"],
    tiff: ["tif", "tiff"],
    pdf: ["pdf"],
};
const ALL_ACCEPTED_FILE_TYPES = Object.keys(ACCEPTED_FILE_TYPE_OPTIONS);

/**
 * Parses the "allowedFileTypes" runtime option (set in the GraFx connector settings),
 * e.g. "jpg; PNG ;tiff", into the Bynder extensions it allows.
 * Case and spaces are ignored, as is a leading dot (".png"). Entries that aren't accepted
 * file types are ignored. When the option is empty or not set, every accepted type is allowed.
 */
function getAllowedExtensions(options: Connector.Dictionary | undefined): Set<string> {
    const raw = (options?.["allowedFileTypes"] ?? "").toString();
    const entries = raw
        .split(";")
        .map((entry) => entry.trim().toLowerCase().replace(/^\./, ""))
        .filter((entry) => entry !== "");
    const fileTypes = entries.length === 0 ? ALL_ACCEPTED_FILE_TYPES : entries;

    const allowed = new Set<string>();
    for (const fileType of fileTypes) {
        for (const ext of ACCEPTED_FILE_TYPE_OPTIONS[fileType] ?? []) {
            allowed.add(ext);
        }
    }
    return allowed;
}

function getExtension(asset: any): string {
    return (asset?.extension?.[0] ?? "").toString().toLowerCase();
}

function isAllowedAsset(asset: any, allowed: Set<string>): boolean {
    return allowed.has(getExtension(asset));
}

function notAllowedAssetError(asset: any, allowed: Set<string>): Error {
    const ext = getExtension(asset) || "unknown";
    const list = allowed.size > 0 ? [...allowed].join(", ") : "none";
    return new Error(`File type "${ext}" of asset "${asset?.name ?? asset?.id}" is not allowed by this connector. Allowed file types: ${list}.`);
}

function datPngUrl(asset: any): string | null {
    const base = (asset?.transformBaseUrl ?? "").toString();
    if (!base) return null;
    return `${base}${base.includes("?") ? "&" : "?"}format=png`;
}

class BynderConnector implements Media.MediaConnector {
    private runtime: Connector.ConnectorRuntimeContext;

    constructor(runtime: Connector.ConnectorRuntimeContext) {
        this.runtime = runtime;
    }

    /**
     * CENTRALIZED REQUEST HELPER
     */
    private async request(endpoint: string, context: Connector.Dictionary, method: "GET" | "POST" = "GET", body?: string) {

        // 2. Execute actual API Call
        const response = await this.runtime.fetch(endpoint, {
            method,
            headers: {
                "Accept": "application/json"
            },
            body
        });

        if (!response.ok) {
            const err = await response.text;
            throw new Error(`Bynder API Error: ${response.status} - ${err}`);
        }

        return response;
    }

    
    getConfigurationOptions(): Connector.ConnectorConfigValue[] {
        return [
            { name: "collection", displayName: "Collection Name", type: "text" },
            { name: "collectionView", displayName: "View as collections", type: "boolean" }
        ];
    }

    getCapabilities(): Media.MediaConnectorCapabilities {
        return {
              query: true,
              detail: true,
              filtering: true,
              metadata: true,
        };
    }

    async query(
    options: Connector.QueryOptions,
    context: Connector.Dictionary
  ): Promise<Media.MediaPage> {
    const allowed = getAllowedExtensions(this.runtime.options);
    let filter = "";
    if (options.filter[0] !== "") {
      filter = options.filter[0];
    }
    if(options.pageSize==1 && !options.collection) {
      const assetId = options.filter[0]
      const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${assetId}/`, context);
      const raw = JSON.parse(res.text);
      return {
        pageSize: options.pageSize,
        data: isAllowedAsset(raw, allowed) ? [this.toMediaDetail(raw)] : [],
        links: {
          nextPage: '',
        },
      }
    }
    let collectionFilter= "";
    if (context.collectionView) {
        context.collection = "";// Ignore collection filter when in collection view mode
    }

    if (options.collection == "/") {
        if (context.collection == null || context.collection === "") {
            collectionFilter = ""; // No filter, fetch all media
        }
        else{
            collectionFilter = context.collection.toString().replace(/\//g, "");
        }
    }
    else {
        collectionFilter = options.collection.toString().replace(/\//g, "");
        context.collection = ""; // Ensure context is updated with collection filter for downstream use
    }

    if (context["collectionView"] && collectionFilter == "") {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/collections/`, context);
        const collections = JSON.parse(res.text);
        const dataFormatted= collections.map((c: any)=> ({
            id: c.id,
            name: c.name,
            relativePath: "/",
            extention: "",
            type: 1, // type 1 for collection, 0 for asset
          }));

        return {
            pageSize: options.pageSize,
            data: dataFormatted,
            links: {
              nextPage: '',
            },
        };
    }


    let cid = "";
    if (collectionFilter !== "") {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/collections/?keyword=${collectionFilter}${filter ? `&keyword=${filter}` : ""}`, context);
        const collections = JSON.parse(res.text);

        if (Array.isArray(collections) && collections.length > 0) {
            cid = collections[0].id;
        }
    }

    const pageNumber = Number(options.pageToken) || 1;
    const resp = await this.request(
      `https://${this.runtime.options["baseURL"]}/api/v4/media/?page=${pageNumber}&limit=${options.pageSize}${cid ? `&collectionId=${cid}` : ""}${filter ? `&keyword=${filter}` : ""}`, context);
    
    const data = JSON.parse(resp.text);

    const dataFormatted= data.filter((d: any) => isAllowedAsset(d, allowed)).map((d: any)=> ({
      id: d.id,
      name: d.name,
      relativePath: '/',
      extention: d.extension[0],
      type: 0, // type 1 for collection, 0 for asset
      metaData: {width: d.width.toString(), height: d.height.toString(), name: d.name.toString(), brandId: d.brandId.toString()},
    }));

    return {
      pageSize: options.pageSize,
      data: dataFormatted,
      links: {
        // Paging follows Bynder's unfiltered page, so filtered-out assets don't end paging early.
        nextPage: data.length === options.pageSize ? String(pageNumber + 1) : '',
      },
  }
}

    async detail(id: string, context: Connector.Dictionary): Promise<Media.MediaDetail> {
        // Fetch detailed asset info including versions for dimensions
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/`, context);
        const asset = JSON.parse(res.text);
        const allowed = getAllowedExtensions(this.runtime.options);
        if (!isAllowedAsset(asset, allowed)) {
            throw notAllowedAssetError(asset, allowed);
        }
        return this.toMediaDetail(asset);
    }

    private toMediaDetail(asset: any): Media.MediaDetail {
        const metadata: Connector.Dictionary = {
            width: asset.width.toString(),
            height: asset.height.toString(),
            name: asset.name,
            brandId: asset.brandId.toString()
        };
        // DYNAMIC METAPROPERTY MAPPING
        // Maps Bynder "metaproperties" to the requested "property_Name" format
        Object.keys(asset)
            .filter((key) => key.startsWith("property_"))
            .forEach((key) => {
                const value = asset[key];
                const name = key.toString().replace(/^property_/, "");
                // Add the value under the raw property name (without prefix), converted to string
                metadata[name] = value.toString();
            });
        return {
            id: asset.id,
            name: asset.name,
            relativePath: "/",
            type: 0,
            metaData: metadata,
        };
    }

        async download(
        id: string,
        previewType: Media.DownloadType,
        intent: Media.DownloadIntent,
        context: Connector.Dictionary
        ): Promise<Connector.ArrayBufferPointer> {

        // Get asset details to determine the file type and the right download URL
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/`, context);
        const asset = JSON.parse(res.text);
        const allowed = getAllowedExtensions(this.runtime.options);
        if (!isAllowedAsset(asset, allowed)) {
            throw notAllowedAssetError(asset, allowed);
        }

        const url = await this.resolveDownloadUrl(id, asset, previewType, context);
        const picture = await this.runtime.fetch(url, { method: "GET" });
        return picture.arrayBuffer;
    }

    private async resolveDownloadUrl(
        id: string,
        asset: any,
        previewType: Media.DownloadType,
        context: Connector.Dictionary
    ): Promise<string> {
        const ext = getExtension(asset);

        // Listing thumbnails: Bynder's own JPEG derivative for every type (small and fast).
        if (previewType === "thumbnail") {
            return asset.thumbnails.thul;
        }

        // TIFF: never send the original (GraFx can't decode it). DAT PNG for every other type.
        if (DAT_EXTENSIONS.includes(ext)) {
            const dat = datPngUrl(asset);
            if (!dat) {
                throw new Error(`Asset "${asset.name}" is a TIFF but Bynder returned no DAT transform URL. Enable Dynamic Asset Transformation for this asset (it may need to be public).`);
            }
            return dat;
        }

        // PDF: transparent DAT PNG for editor previews, original vector PDF for output (fullres).
        if (PDF_EXTENSIONS.includes(ext)) {
            if (previewType === "mediumres" || previewType === "highres") {
                const dat = datPngUrl(asset);
                if (dat) return dat;
                // No DAT for this asset: fall back to Bynder's preview derivative (opaque, but it renders).
                return asset.thumbnails.webimage;
            }
            return this.getOriginalUrl(id, context);
        }

        // JPG / PNG: unchanged behaviour.
        if (previewType === "mediumres") {
            return asset.thumbnails.webimage;
        }
        return this.getOriginalUrl(id, context);
    }

    private async getOriginalUrl(id: string, context: Connector.Dictionary): Promise<string> {
        const res = await this.request(`https://${this.runtime.options["baseURL"]}/api/v4/media/${id}/download`, context);
        return JSON.parse(res.text).s3_file;
    }
}

export default BynderConnector;