import type { RemoteScope, RemoteToolName } from "./types.js";

/**
 * Tools of the directory-facing resource (`/mcp/devices`). Each one does a
 * single operation, so a client can tell a read from a change by its name and
 * annotations. The gateway translates every call to an existing signed action,
 * which means device agents need no update and policy checks stay in one place.
 */
export interface DirectoryTool {
  title: string;
  description: string;
  /** The existing tool that does the work; absent for tools answered here. */
  source?: RemoteToolName;
  /** Arguments the caller can never choose, such as the operation. */
  fixedArgs?: Record<string, unknown>;
  scopes: RemoteScope[];
  effect: "read" | "add" | "change";
  properties: Record<string, unknown>;
  required: string[];
}

export const DIRECTORY_DEVICE_LIST_TOOL = "list_devices";

const device = {
  type: "string",
  minLength: 1,
  description: "Device name exactly as returned by list_devices.",
};
const path = {
  type: "string",
  minLength: 1,
  description: "Absolute path on the device.",
};
const searchOptions = {
  root_path: {
    type: "string",
    minLength: 1,
    description: "Folder to search. Omit to search every folder the owner allowed.",
  },
  max_depth: { type: "integer", minimum: 0, maximum: 5, default: 3 },
  max_results: { type: "integer", minimum: 1, maximum: 50, default: 20 },
  include_hidden: { type: "boolean", default: false },
};
const editText = {
  old_text: {
    type: "string",
    minLength: 1,
    maxLength: 20000,
    description: "Exact text to replace. It must occur once in the file.",
  },
  new_text: { type: "string", maxLength: 20000 },
};

const FILE_READ: RemoteScope[] = ["files:read"];
const FILE_CHANGE: RemoteScope[] = ["files:write"];
const FILE_READ_AND_CHANGE: RemoteScope[] = ["files:write", "files:read"];

export const DIRECTORY_TOOLS = new Map<string, DirectoryTool>(
  Object.entries({
    [DIRECTORY_DEVICE_LIST_TOOL]: {
      title: "List Devices",
      description:
        "List the computers and servers connected to the signed-in account, with their online state and operating system. When none is connected, the result explains how to add one.",
      source: "list_agents",
      scopes: ["agents:read"],
      effect: "read",
      properties: {},
      required: [],
    },
    get_device_setup_link: {
      title: "Get Device Setup Link",
      description:
        "Get the web page where the account owner can connect another computer. This only returns a link; it does not add a device or issue credentials.",
      scopes: ["agents:read"],
      effect: "read",
      properties: {},
      required: [],
    },
    get_device_status: {
      title: "Get Device Status",
      description: "Read uptime, load, memory and disk use of one online device.",
      source: "get_system_status",
      scopes: ["status:read"],
      effect: "read",
      properties: { device },
      required: ["device"],
    },
    read_logs: {
      title: "Read Recent Logs",
      description:
        "Read the latest lines of a system service log or of a log file the device owner allowed.",
      source: "tail_logs",
      scopes: ["logs:read"],
      effect: "read",
      properties: {
        device,
        unit_or_file: {
          type: "string",
          minLength: 1,
          description: "Service name, such as nginx, or the absolute path of a log file.",
        },
        lines: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      },
      required: ["device", "unit_or_file"],
    },
    find_files: {
      title: "Find Files",
      description:
        "Find files by name in the folders the device owner allowed. File contents are not read.",
      source: "file_search",
      scopes: FILE_READ,
      effect: "read",
      properties: {
        device,
        name_pattern: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description:
            "Part of the file name, or a pattern with * and ?. Not case-sensitive; no folder separators.",
        },
        ...searchOptions,
      },
      required: ["device", "name_pattern"],
    },
    search_file_contents: {
      title: "Search File Contents",
      description:
        "Find text files that contain a phrase, with the first matching line of each. Checks at most 128 files of up to 128 KiB; the result says when it was cut short.",
      source: "file_content_search",
      scopes: FILE_READ,
      effect: "read",
      properties: {
        device,
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Literal text on one line, not a regular expression.",
        },
        name_pattern: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Only look in files whose name matches. Defaults to all files.",
        },
        ...searchOptions,
        case_sensitive: { type: "boolean", default: false },
      },
      required: ["device", "query"],
    },
    get_file_info: {
      title: "Get File Info",
      description: "Read the type, size and last change time of one file or folder.",
      source: "file_inspect",
      fixedArgs: { operation: "stat" },
      scopes: FILE_READ,
      effect: "read",
      properties: { device, path },
      required: ["device", "path"],
    },
    list_folder: {
      title: "List Folder",
      description: "List the files and folders directly inside one folder.",
      source: "file_inspect",
      fixedArgs: { operation: "list" },
      scopes: FILE_READ,
      effect: "read",
      properties: {
        device,
        path,
        max_entries: { type: "integer", minimum: 1, maximum: 100, default: 50 },
      },
      required: ["device", "path"],
    },
    read_file: {
      title: "Read File",
      description:
        "Read a text file. For a large file, read it in parts with offset_bytes and max_bytes.",
      source: "file_read",
      scopes: FILE_READ,
      effect: "read",
      properties: {
        device,
        path,
        offset_bytes: { type: "integer", minimum: 0, maximum: 2147483647 },
        max_bytes: { type: "integer", minimum: 4, maximum: 1048576 },
      },
      required: ["device", "path"],
    },
    preview_file_edit: {
      title: "Preview File Edit",
      description:
        "Show what replacing one piece of text in a file would change, without changing it. Returns the before_sha256 that edit_file needs.",
      source: "file_replace",
      fixedArgs: { dry_run: true },
      scopes: FILE_READ_AND_CHANGE,
      effect: "read",
      properties: { device, path, ...editText },
      required: ["device", "path", "old_text", "new_text"],
    },
    edit_file: {
      title: "Edit File",
      description:
        "Replace one piece of text in an existing file. Needs the before_sha256 from preview_file_edit and stops if the file changed since then.",
      source: "file_replace",
      fixedArgs: { dry_run: false },
      scopes: FILE_READ_AND_CHANGE,
      effect: "change",
      properties: {
        device,
        path,
        ...editText,
        expected_sha256: {
          type: "string",
          pattern: "^[a-f0-9]{64}$",
          description: "The before_sha256 returned by preview_file_edit.",
        },
      },
      required: ["device", "path", "old_text", "new_text", "expected_sha256"],
    },
    write_file: {
      title: "Write File",
      description:
        "Create a text file, or replace the whole content of an existing one. The previous content is not kept.",
      source: "file_write",
      scopes: FILE_CHANGE,
      effect: "change",
      properties: { device, path, content: { type: "string" } },
      required: ["device", "path", "content"],
    },
    create_folder: {
      title: "Create Folder",
      description: "Create a folder.",
      source: "file_manage",
      fixedArgs: { operation: "mkdir" },
      scopes: FILE_CHANGE,
      effect: "add",
      properties: {
        device,
        path,
        recursive: {
          type: "boolean",
          default: false,
          description: "Also create missing parent folders.",
        },
      },
      required: ["device", "path"],
    },
    copy_file: {
      title: "Copy File",
      description:
        "Copy one file to a new path on the same device. Stops if something already exists there.",
      source: "file_manage",
      fixedArgs: { operation: "copy", overwrite: false },
      scopes: FILE_READ_AND_CHANGE,
      effect: "add",
      properties: { device, path, destination_path: path },
      required: ["device", "path", "destination_path"],
    },
    move_file_or_folder: {
      title: "Move or Rename",
      description: "Move or rename a file or folder on the same device.",
      source: "file_manage",
      fixedArgs: { operation: "move" },
      scopes: FILE_CHANGE,
      effect: "change",
      properties: {
        device,
        path,
        destination_path: path,
        overwrite: {
          type: "boolean",
          default: false,
          description: "Replace whatever exists at the destination.",
        },
      },
      required: ["device", "path", "destination_path"],
    },
    delete_file_or_folder: {
      title: "Delete File or Folder",
      description: "Permanently delete a file or folder. It does not go to a recycle bin.",
      source: "file_manage",
      fixedArgs: { operation: "remove" },
      scopes: FILE_CHANGE,
      effect: "change",
      properties: {
        device,
        path,
        recursive: {
          type: "boolean",
          default: false,
          description: "Required to delete a folder that is not empty, with everything in it.",
        },
      },
      required: ["device", "path"],
    },
    restart_service: {
      title: "Restart Service",
      description:
        "Restart one system service the device owner allowed. The service is briefly unavailable.",
      source: "restart_service",
      scopes: ["service:manage"],
      effect: "change",
      properties: {
        device,
        service: { type: "string", minLength: 1, description: "Service name, such as nginx." },
      },
      required: ["device", "service"],
    },
  } satisfies Record<string, DirectoryTool>),
);
