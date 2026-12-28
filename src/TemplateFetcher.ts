
import { download, readJsonFromRoot } from './utils.js';
import ConsoleWriter from './ConsoleWriter.js';
import JSZip from 'jszip';
import VisualGenerator, { generateVisualName } from "./VisualGenerator.js";
import { exec } from 'child_process';
import fs from 'fs-extra';
import path from 'path';

const config = await readJsonFromRoot('config.json');

export default class TemplateFetcher {
    private templateName: string;
    private visualName: string;
    private folderName: string;
    private apiVersion: string;
    private force: boolean;

    constructor(templateName: string, visualName: string, apiVersion: string, force = false) {
        this.templateName = templateName;
        this.visualName = TemplateFetcher.getVisualName(visualName);
        this.folderName = `${this.visualName}`;
        this.apiVersion = apiVersion;
        this.force = force;
    }

    /**
     * Applies the bundled templates' name rules (see VisualGenerator.generateVisual), so the name is also a plain folder name
     */
    private static getVisualName(visualName: string): string {
        const name = generateVisualName(visualName);
        const validationResult = VisualGenerator.checkVisualName(name);
        if (!name || validationResult) {
            throw new Error(validationResult || "Invalid visual name");
        }
        // With force the folder is removed, so it has to be directly inside the current folder
        const folder = path.resolve(name);
        if (path.dirname(folder) !== path.resolve() || path.basename(folder) !== name) {
            throw new Error("The visual folder has to be directly inside the current folder");
        }
        return name;
    }

    fetch(): Promise<void> {
        this.checkVisualFolder();
        // The template goes into a new folder next to the visual folder first, so that an existing visual is replaced only once the template is ready
        const stagingFolder = fs.mkdtempSync(`.${this.folderName}-`);
        return download.call(this, config.visualTemplates[this.templateName], path.join(stagingFolder, "template.zip"))
            .then(this.extractFiles.bind(this))
            .then(() => this.replaceVisualFolder(stagingFolder))
            .catch(async (error) => {
                await fs.remove(stagingFolder).catch(() => ConsoleWriter.warning(`${stagingFolder} was not deleted`));
                throw error;
            })
            .then(this.removeZipFile.bind(this))
            .then(this.setVisualGUID.bind(this))
            .then(this.setApiVersion.bind(this))
            .then(this.runNpmInstall.bind(this))
            .then(this.showNextSteps.bind(this));
    }

    checkVisualFolder() {
        // lstat, so that a link at the folder's path counts as existing too
        if (!this.force && fs.lstatSync(this.folderName, { throwIfNoEntry: false })) {
            throw new Error('This visual already exists. Use force to overwrite.');
        }
    }

    async replaceVisualFolder(stagingFolder: string) {
        // Again, in case the folder was created during the download
        this.checkVisualFolder();
        // The old folder is moved aside first, so that it can be put back if the new one can't be moved in
        const oldFolder = fs.lstatSync(this.folderName, { throwIfNoEntry: false }) ? `${stagingFolder}-old` : undefined;
        if (oldFolder) {
            await fs.rename(this.folderName, oldFolder);
        }
        try {
            await fs.rename(stagingFolder, this.folderName);
        } catch (error) {
            if (oldFolder) {
                await fs.rename(oldFolder, this.folderName);
            }
            throw error;
        }
        if (oldFolder) {
            // Links left in the old folder are removed, not followed
            await fs.remove(oldFolder).catch(() => ConsoleWriter.warning(`${oldFolder} was not deleted`));
        }
    }

    async removeZipFile() {
        const folder = path.join("./", this.folderName);
        const fileName = path.join(folder, "template.zip");
        await fs.unlink(`.${path.sep}${fileName}`).catch(() => {
            ConsoleWriter.warning(`.${path.sep}${fileName} was not deleted`);
        });
    }

    async extractFiles(file) {
        const filePath = path.join(process.cwd(), file.path);
        const visualFolder = path.dirname(filePath);
        const buffer = await fs.readFile(filePath);
        const zip = await JSZip.loadAsync(buffer);

        const filesList = Object.keys(zip.files);
        for (const filename of filesList) {
            // Template archives keep everything in one top-level folder (e.g. "powerbi-visuals-circlecard-react-master/"), which maps to the visual folder
            const topFolderEnd = filename.indexOf("/");
            const dest = path.join(visualFolder, filename.substring(topFolderEnd + 1));

            const relativeDest = path.relative(visualFolder, dest);
            if (topFolderEnd === -1 || relativeDest === ".." || relativeDest.startsWith(".." + path.sep) || path.isAbsolute(relativeDest)) {
                ConsoleWriter.warning(`Skipped ${filename} from the template: it points outside of the visual folder`);
                continue;
            }

            if (filename.endsWith("/")) {
                await fs.ensureDir(dest);
            } else {
                const content = await zip.file(filename)?.async('nodebuffer');
                await fs.outputFile(dest, content);
            }
        }
    }

    async setApiVersion() {
        if (!this.apiVersion) {
            return;
        }
        ConsoleWriter.info(`Set Visual API to ${this.apiVersion}`);
        const packageJsonFile = path.join(process.cwd(), this.folderName, "package.json");
        const packageJson = await fs.readJson(packageJsonFile);
        if (packageJson.devDependencies && packageJson.devDependencies["powerbi-visuals-api"]) {
            packageJson.devDependencies["powerbi-visuals-api"] = `~${this.apiVersion}`;
        }
        if (packageJson.dependencies && packageJson.dependencies["powerbi-visuals-api"]) {
            packageJson.dependencies["powerbi-visuals-api"] = `~${this.apiVersion}`;
        }
        await fs.writeJSON(packageJsonFile, packageJson);
    }

    async setVisualGUID() {
        const pbivizJsonFile = path.join(process.cwd(), this.folderName, "pbiviz.json");
        const pbivizJson = await fs.readJson(pbivizJsonFile);
        pbivizJson.visual.guid = this.visualName + VisualGenerator.generateVisualGuid();
        await fs.writeJSON(pbivizJsonFile, pbivizJson);
    }

    runNpmInstall() {
        return new Promise((resolve, reject) => {
            ConsoleWriter.info("Installing packages...");
            process.chdir(this.folderName);
            // const { stdout, stderr } = await exec('ls');
            const child = exec('npm install', (error, stdout, stderr) => {
                if (error) {
                    ConsoleWriter.error(error.stack);
                    ConsoleWriter.error(`Error code: ${error.code}`);
                    ConsoleWriter.error(`Signal received: ${error.signal}`);
                }
                ConsoleWriter.warning(stderr);
                ConsoleWriter.info(stdout);
                resolve(true);
            });
            child.on("error", (er) => {
                ConsoleWriter.error(er);
                reject();
            });
            child.on("exit", (code) => {
                if (code !== 0) {
                    ConsoleWriter.error(`npm install stopped with code ${code}`);
                    reject();
                }
            });
        });
    }

    showNextSteps() {
        ConsoleWriter.blank();
        ConsoleWriter.info("Run `npm run start` to start visual development");
        ConsoleWriter.info("Run `npm run package` to create visual package");
    }
}
