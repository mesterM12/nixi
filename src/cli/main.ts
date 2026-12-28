import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { runMain } from "@effect/platform-node-shared/NodeRuntime";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Console, Effect, Layer } from "effect";
import {
  CliConfig,
  CliError,
  CliOutput,
  Command,
  GlobalFlag,
} from "effect/cli";
import pkg from "../../package.json" with { type: "json" };
import { cli } from "./commands";

const platform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeFileSystem.layer,
      NodePath.layer,
      NodeStdio.layer,
      NodeTerminal.layer,
    ),
  ),
);

// The default presenter prints help to stdout and can echo private arguments on errors.
const presenter = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation" ||
    (event._tag === "Help" && event.reason === "Implicit")
      ? Effect.void
      : CliOutput.defaultPresenter.present(event),
});

function usage(error: CliError.CliError): string {
  switch (error._tag) {
    case "ShowHelp": {
      const reason = error.errors.length
        ? usage(error.errors[0])
        : "Expected a command.";
      return `${reason} See ${error.commandPath.join(" ")} --help.`;
    }
    case "InvalidValue":
      return `Invalid value for ${error.kind === "flag" ? "--" : ""}${error.option}.`;
    case "MissingArgument":
      return `Missing argument: ${error.argument}.`;
    case "MissingOption":
      return `Missing option: ${error.option}.`;
    case "UnexpectedArgument":
      return "Unexpected argument.";
    case "UnknownSubcommand":
      return "Unknown command.";
    case "UnrecognizedOption":
      return "Unknown flag.";
    default:
      return "Invalid arguments.";
  }
}

const program = cli.pipe(
  Command.run({ version: pkg.version }),
  Effect.provide(
    Layer.mergeAll(
      platform,
      presenter,
      CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
    ),
  ),
  Effect.catch((error) => {
    if (CliError.isCliError(error)) {
      process.exitCode = 2;
      return Console.error(`nixi: ${usage(error)}`);
    }
    process.exitCode = error.code;
    return Console.error(`nixi: ${error.message}`);
  }),
);

runMain(program, { disableErrorReporting: true });
