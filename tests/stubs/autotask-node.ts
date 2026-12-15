// Stand-in for the former autotask-node SDK dependency. The service layer no
// longer uses it; a few legacy tests still jest.mock() the module by name.
export class AutotaskClient {
  static async create(): Promise<AutotaskClient> {
    return new AutotaskClient();
  }
}
