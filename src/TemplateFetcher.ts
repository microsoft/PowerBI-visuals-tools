
import { createFolder, download, readJsonFromRoot } from './utils.js';
import ConsoleWriter from './ConsoleWriter.js';
import JSZip from 'jszip';
import VisualGenerator from "./VisualGenerator.js";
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
        this.visualName = visualName;
        this.folderName = `${this.visualName}`;
        this.apiVersion = apiVersion;
        this.force = force;
    }

    fetch() {
        const folder = this.createVisualFolder();
        download.call(this, config.visualTemplates[this.templateName], path.join(folder, "template.zip"))
            .then(this.extractFiles.bind(this))
            .then(this.removeZipFile.bind(this))
            .then(this.setVisualGUID.bind(this))
            .then(this.setApiVersion.bind(this))
            .then(this.runNpmInstall.bind(this))
            .then(this.showNextSteps.bind(this));
    }

    createVisualFolder(): string {
        const folder = path.join("./", this.folderName);
        // lstat, so that a link at the folder's path counts as existing too
        if (fs.lstatSync(folder, { throwIfNoEntry: false })) {
            if (!this.force) {
                throw new Error('This visual already exists. Use force to overwrite.');
            }
            // Extracting over the old tree could follow links left in it, so start from an empty folder
            fs.removeSync(folder);
        }
        return createFolder.call(this, this.folderName);
    }

    async removeZipFile() {
        const folder = path.join("./", this.folderName);
        const fileName = path.join(folder, "template.zip");
        await fs.unlink(`.${path.sep}${fileName}`, (err) => {
            if (err) {
                ConsoleWriter.warning(`.${path.sep}${fileName} was not deleted`);
            }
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
